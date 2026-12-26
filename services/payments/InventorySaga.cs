using System.Diagnostics;
using System.Security.Cryptography;
using Npgsql;

namespace Payments;

/// <summary>
/// Recovers the inventory half of the charge saga after the charge commits.
/// A database transaction owns an operation while its idempotent HTTP call is
/// in flight. A crash therefore rolls back PENDING, rather than losing the
/// compensation. No bearer tokens or IdP secrets are persisted or proxied.
/// </summary>
public sealed class InventorySaga(
    string connectionString,
    IHttpClientFactory httpClients,
    ILogger<InventorySaga> logger,
    string chargeKey) : BackgroundService
{
    public const string ActivitySourceName = "Payments.InventorySaga";
    private static readonly ActivitySource ActivitySource = new(ActivitySourceName);
    private readonly CancellationTokenSource _wake = new();
    private int _signal;

    internal static string SqlSchema => """
        CREATE TABLE IF NOT EXISTS inventory_saga_operations (
            charge_id uuid PRIMARY KEY,
            hold_id text NOT NULL,
            path text NOT NULL,
            idempotency_key text NOT NULL,
            trace_id char(32) NOT NULL,
            parent_span_id char(16) NOT NULL,
            attempts integer NOT NULL DEFAULT 0,
            completed_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS inventory_saga_pending_idx
            ON inventory_saga_operations (created_at) WHERE completed_at IS NULL;
        """;

    public static Task Enqueue(NpgsqlConnection connection, NpgsqlTransaction transaction,
        Guid chargeId, string holdId, bool succeeded, string traceId, Activity? activity)
    {
        // The Activity ID format is W3C in normal operation. Derive the IDs
        // explicitly so a malformed external trace header cannot become a
        // stored synthetic parent.
        var trace = activity?.TraceId.ToString() ?? traceId;
        var span = activity?.SpanId.ToString() ?? "";
        if (trace.Length != 32 || span.Length != 16
            || trace.All(c => c == '0') || span.All(c => c == '0')
            || !trace.All(Uri.IsHexDigit) || !span.All(Uri.IsHexDigit))
        {
            trace = Guid.NewGuid().ToString("N");
            span = RandomNumberGenerator.GetHexString(8).ToLowerInvariant();
        }
        var command = new NpgsqlCommand("""
            INSERT INTO inventory_saga_operations
                (charge_id, hold_id, path, idempotency_key, trace_id, parent_span_id)
            VALUES (@charge, @hold, @path, @key, @trace, @span)
            ON CONFLICT (charge_id) DO NOTHING
            """, connection, transaction);
        command.Parameters.AddWithValue("charge", chargeId);
        command.Parameters.AddWithValue("hold", holdId);
        command.Parameters.AddWithValue("path", $"/holds/{holdId}/{(succeeded ? "confirm" : "release")}");
        command.Parameters.AddWithValue("key", succeeded ? $"charge-confirm-{chargeId}" : $"charge-release-{chargeId}");
        command.Parameters.AddWithValue("trace", trace.ToLowerInvariant());
        command.Parameters.AddWithValue("span", span.ToLowerInvariant());
        return command.ExecuteNonQueryAsync();
    }

    public void Wake() => Interlocked.Exchange(ref _signal, 1);

    public Task<bool> AttemptNow(Guid chargeId, CancellationToken cancellationToken = default)
        => ProcessOne(chargeId, cancellationToken);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                while (await ProcessOne(null, stoppingToken)) { }
                Interlocked.Exchange(ref _signal, 0);
                // Scan bounded rows continuously while work exists, otherwise
                // wait for a committed charge or the periodic recovery tick.
                using var delay = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken, _wake.Token);
                await Task.Delay(TimeSpan.FromSeconds(_signal == 1 ? 0.01 : 1), delay.Token);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "inventory saga recovery iteration failed");
                try { await Task.Delay(1000, stoppingToken); }
                catch (OperationCanceledException) { }
            }
        }
    }

    private async Task<bool> ProcessOne(Guid? explicitId, CancellationToken cancellationToken)
    {
        try
        {
            await using var connection = new NpgsqlConnection(connectionString);
            await connection.OpenAsync(cancellationToken);
            await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
            SagaOperation? operation = null;
            await using (var select = new NpgsqlCommand("""
                SELECT charge_id, hold_id, path, idempotency_key, trace_id, parent_span_id
                FROM inventory_saga_operations
                WHERE completed_at IS NULL
                  AND (@id::uuid IS NULL OR charge_id = @id::uuid)
                ORDER BY created_at
                FOR UPDATE SKIP LOCKED
                LIMIT 1
                """, connection, transaction))
            {
                select.Parameters.AddWithValue("id", (object?)explicitId ?? DBNull.Value);
                select.CommandTimeout = 8;
                await using var reader = await select.ExecuteReaderAsync(cancellationToken);
                if (await reader.ReadAsync(cancellationToken))
                    operation = new SagaOperation(reader.GetGuid(0), reader.GetString(1), reader.GetString(2),
                        reader.GetString(3), reader.GetString(4), reader.GetString(5));
            }
            if (operation is null) return false;

            var parent = $"00-{operation.TraceId}-{operation.ParentSpanId}-01";
            using var activity = ActivitySource.StartActivity("payments.inventory.saga", ActivityKind.Internal, parent);
            activity?.SetTag("charge_id", operation.ChargeId.ToString());
            // Older draft rows stored only /confirm or /release. Repair the
            // URI while retaining the same charge id and idempotency key.
            var path = operation.Path.StartsWith("/holds/", StringComparison.Ordinal)
                ? operation.Path : $"/holds/{operation.HoldId}{operation.Path}";
            using (var request = new HttpRequestMessage(HttpMethod.Post, new Uri(path, UriKind.Relative)))
            {
                request.Headers.TryAddWithoutValidation("Idempotency-Key", operation.IdempotencyKey);
                request.Headers.TryAddWithoutValidation("X-Inventory-Charge-Key", chargeKey);
                using var response = await httpClients.CreateClient("inventory").SendAsync(request, cancellationToken);
                response.EnsureSuccessStatusCode();
            }
            await using (var complete = new NpgsqlCommand(
                "UPDATE inventory_saga_operations SET attempts = attempts + 1, completed_at = now() WHERE charge_id = @id", connection, transaction))
            {
                complete.Parameters.AddWithValue("id", operation.ChargeId);
                await complete.ExecuteNonQueryAsync(cancellationToken);
            }
            await transaction.CommitAsync(cancellationToken);
            return true;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { return false; }
        catch (Exception ex)
        {
            // Any rolled back PENDING operation is picked up on the next tick,
            // including after abrupt process termination. Inventory's
            // idempotent replay makes uncertain HTTP outcomes safe to retry.
            logger.LogDebug("pending inventory saga operation: {Operation}", ex.GetType().Name);
            return false;
        }
    }

    public override void Dispose()
    {
        _wake.Cancel();
        _wake.Dispose();
        base.Dispose();
    }

    private sealed record SagaOperation(Guid ChargeId, string HoldId, string Path, string IdempotencyKey,
        string TraceId, string ParentSpanId);
}
