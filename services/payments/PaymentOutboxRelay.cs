using System.Diagnostics;
using System.Text;
using System.Text.Json;
using NATS.Client.Core;
using NATS.Client.JetStream;
using NATS.Client.JetStream.Models;
using Npgsql;

namespace Payments;

/// <summary>At-least-once delivery of the payments transactional outbox.</summary>
public sealed class PaymentOutboxRelay(string connectionString, string natsUrl,
    ILogger<PaymentOutboxRelay> logger) : BackgroundService
{
    public const string ActivitySourceName = "Payments.Outbox";
    private static readonly ActivitySource Source = new(ActivitySourceName);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await using var connection = new NatsConnection(NatsOpts.Default with { Url = natsUrl });
                await connection.ConnectAsync();
                var jetStream = new NatsJSContext(connection);
                await EnsureStream(jetStream, stoppingToken);
                while (!stoppingToken.IsCancellationRequested && connection.ConnectionState == NatsConnectionState.Open)
                {
                    var delivered = await DeliverPending(jetStream, stoppingToken);
                    if (delivered == 0)
                        await Task.Delay(TimeSpan.FromSeconds(delivered < 0 ? 1 : 0.2), stoppingToken);
                }
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "payments outbox relay is retrying; committed events stay pending");
                try { await Task.Delay(1000, stoppingToken); }
                catch (OperationCanceledException) { }
            }
        }
    }

    private static async Task EnsureStream(NatsJSContext jetStream, CancellationToken cancellationToken)
    {
        try
        {
            await jetStream.CreateStreamAsync(new StreamConfig("payments_events", ["payments.events.v1"]), cancellationToken);
        }
        catch (NatsJSApiException ex) when (ex.Message.Contains("stream name already in use", StringComparison.OrdinalIgnoreCase))
        {
            // An existing stream is reused. Its persistence is checked by the
            // JetStream publish acknowledgement, not merely by HTTP health.
        }
    }

    private async Task<int> DeliverPending(NatsJSContext jetStream, CancellationToken cancellationToken)
    {
        try
        {
            await using var connection = new NpgsqlConnection(connectionString);
            await connection.OpenAsync(cancellationToken);
            await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
            var events = new List<OutboxRow>();
            await using (var command = new NpgsqlCommand("""
                SELECT id, type, version, occurred_at, trace_id, producer, data::text, parent_span_id
                FROM outbox_event WHERE published = false
                ORDER BY occurred_at FOR UPDATE SKIP LOCKED LIMIT 25
                """, connection, transaction))
            {
                command.CommandTimeout = 8;
                await using var reader = await command.ExecuteReaderAsync(cancellationToken);
                while (await reader.ReadAsync(cancellationToken))
                    events.Add(new OutboxRow(reader.GetGuid(0), reader.GetString(1), reader.GetInt32(2),
                        reader.GetFieldValue<DateTimeOffset>(3), reader.IsDBNull(4) ? "" : reader.GetString(4),
                        reader.GetString(5), reader.GetString(6), reader.IsDBNull(7) ? "" : reader.GetString(7)));
            }

            foreach (var row in events)
            {
                ActivityContext remoteContext = ActivityContext.TryParse(TraceParent(row.TraceId, row.ParentSpanId), null, out var parsed)
                    ? parsed : default;
                using var activity = Source.StartActivity("payments.outbox.publish", ActivityKind.Producer,
                    remoteContext);
                activity?.SetTag("messaging.message.id", row.Id.ToString());
                activity?.SetTag("messaging.destination", "payments.events");
                var traceId = activity?.TraceId.ToString() ?? row.TraceId;
                using var document = JsonDocument.Parse(row.Data);
                var envelope = JsonSerializer.Serialize(new
                {
                    id = row.Id,
                    type = row.Type,
                    version = row.Version,
                    occurred_at = row.OccurredAt,
                    trace_id = traceId,
                    producer = row.Producer,
                    data = document.RootElement.Clone(),
                });
                var acknowledgement = await jetStream.PublishAsync(
                    "payments.events.v1",
                    Encoding.UTF8.GetBytes(envelope),
                    opts: new NatsJSPubOpts { MsgId = row.Id.ToString() },
                    cancellationToken: cancellationToken);
                acknowledgement.EnsureSuccess();
                await using var update = new NpgsqlCommand("""
                    UPDATE outbox_event SET published = true, trace_id = @trace
                    WHERE id = @id AND published = false
                    """, connection, transaction);
                update.Parameters.AddWithValue("id", row.Id);
                update.Parameters.AddWithValue("trace", traceId);
                if (await update.ExecuteNonQueryAsync(cancellationToken) != 1) return -1;
            }

            // Crash after acknowledgement but before commit produces an
            // intentional duplicate: event.id is the consumer dedup key.
            await transaction.CommitAsync(cancellationToken);
            return events.Count;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogDebug("outbox delivery attempt: {Operation}", ex.GetType().Name);
            return -1;
        }
    }

    private static string? TraceParent(string traceId, string parentSpanId)
    {
        return traceId.Length == 32 && parentSpanId.Length == 16
            && traceId.All(Uri.IsHexDigit) && parentSpanId.All(Uri.IsHexDigit)
            && traceId.Any(c => c != '0') && parentSpanId.Any(c => c != '0')
            ? $"00-{traceId.ToLowerInvariant()}-{parentSpanId.ToLowerInvariant()}-01"
            : null;
    }

    private sealed record OutboxRow(Guid Id, string Type, int Version, DateTimeOffset OccurredAt,
        string TraceId, string Producer, string Data, string ParentSpanId);
}
