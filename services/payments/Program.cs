using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Npgsql;
using OpenTelemetry.Exporter;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;

var builder = WebApplication.CreateBuilder(args);

var connString = Environment.GetEnvironmentVariable("ConnectionStrings__Default")
    ?? "Host=localhost;Database=payments;Username=payments_app;Password=payments_app";
// Cap the pool below Postgres max_connections (100) so a retry storm waits in
// the app pool instead of failing with "too many clients already".
connString = new NpgsqlConnectionStringBuilder(connString) { MaxPoolSize = 40, Timeout = 15 }.ConnectionString;
var inventoryUrl = Environment.GetEnvironmentVariable("INVENTORY_URL") ?? "http://localhost:8002";

// Tracing (ADR-0009): inbound HTTP server spans, outbound HttpClient spans for
// the inventory saga calls, exported over OTLP/HTTP when an endpoint is set.
var otelEndpoint = Environment.GetEnvironmentVariable("OTEL_EXPORTER_OTLP_ENDPOINT");
builder.Services.AddOpenTelemetry()
    .ConfigureResource(r => r.AddService("payments"))
    .WithTracing(tracing =>
    {
        tracing.AddAspNetCoreInstrumentation();
        tracing.AddHttpClientInstrumentation();
        if (!string.IsNullOrWhiteSpace(otelEndpoint))
        {
            tracing.AddOtlpExporter(o =>
            {
                o.Endpoint = new Uri(otelEndpoint.TrimEnd('/') + "/v1/traces");
                o.Protocol = OtlpExportProtocol.HttpProtobuf;
            });
        }
    });
builder.Services.AddHttpClient("inventory", c =>
{
    c.BaseAddress = new Uri(inventoryUrl);
    c.Timeout = TimeSpan.FromSeconds(3);
});

var app = builder.Build();

async Task<NpgsqlConnection> Open()
{
    var conn = new NpgsqlConnection(connString);
    await conn.OpenAsync();
    return conn;
}

async Task EnsureSchema()
{
    for (var attempt = 0; attempt < 30; attempt++)
    {
        try
        {
            await using var conn = await Open();
            await using var cmd = new NpgsqlCommand(@"
CREATE TABLE IF NOT EXISTS charges (
    charge_id uuid PRIMARY KEY,
    hold_id text NOT NULL,
    account_id text NOT NULL,
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    currency text NOT NULL CHECK (currency IN ('IDR','USD','EUR')),
    status text NOT NULL CHECK (status IN ('SUCCEEDED','DECLINED','REFUNDED')),
    promoter_id text NOT NULL DEFAULT 'default',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS refunds (
    refund_id uuid PRIMARY KEY,
    charge_id uuid NOT NULL REFERENCES charges(charge_id),
    amount_minor bigint NOT NULL,
    currency text NOT NULL,
    reason text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
    key text NOT NULL,
    endpoint text NOT NULL,
    request_hash text NOT NULL,
    status_code integer NOT NULL,
    response_body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (key, endpoint)
);
CREATE TABLE IF NOT EXISTS audit_log (
    id bigserial PRIMARY KEY,
    resource_id text NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL,
    outcome text NOT NULL,
    trace_id text,
    at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS outbox_event (
    id uuid PRIMARY KEY,
    type text NOT NULL,
    version integer NOT NULL DEFAULT 1,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    trace_id text,
    producer text NOT NULL DEFAULT 'payments',
    data jsonb NOT NULL,
    published boolean NOT NULL DEFAULT false
);", conn);
            await cmd.ExecuteNonQueryAsync();
            return;
        }
        catch
        {
            await Task.Delay(1000);
        }
    }
}

static Guid Uuid7()
{
    var bytes = RandomNumberGenerator.GetBytes(16);
    var millis = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    bytes[0] = (byte)(millis >> 40);
    bytes[1] = (byte)(millis >> 32);
    bytes[2] = (byte)(millis >> 24);
    bytes[3] = (byte)(millis >> 16);
    bytes[4] = (byte)(millis >> 8);
    bytes[5] = (byte)millis;
    bytes[6] = (byte)((bytes[6] & 0x0f) | 0x70);
    bytes[8] = (byte)((bytes[8] & 0x3f) | 0x80);
    return new Guid(bytes, bigEndian: true);
}

static string Sha256(string input)
{
    return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(input))).ToLowerInvariant();
}

// Trace context: adopt a valid incoming traceparent, otherwise start a new trace.
app.Use(async (ctx, next) =>
{
    string? traceId = null;
    var incoming = ctx.Request.Headers["traceparent"].ToString();
    var parts = incoming.Split('-');
    if (parts.Length == 4 && parts[0] == "00" && parts[1].Length == 32 && parts[1] != new string('0', 32)
        && parts[2].Length == 16 && parts[1].All(c => Uri.IsHexDigit(c)))
    {
        traceId = parts[1].ToLowerInvariant();
    }
    traceId ??= Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
    ctx.Items["traceId"] = traceId;
    ctx.Response.Headers["X-Trace-Id"] = traceId;
    await next();
});

app.MapGet("/health/live", () => Results.Json(new { status = "ok", service = "payments" }));
app.MapGet("/health/ready", async () =>
{
    try
    {
        await using var conn = await Open();
        await using var cmd = new NpgsqlCommand("SELECT 1", conn);
        await cmd.ExecuteScalarAsync();
        return Results.Json(new { status = "ok", database = "ok" });
    }
    catch
    {
        return Results.Json(new { status = "unavailable" }, statusCode: 503);
    }
});

app.MapPost("/charges", async (HttpContext ctx) =>
{
    var traceId = (string)ctx.Items["traceId"]!;
    var key = ctx.Request.Headers["Idempotency-Key"].ToString();
    if (string.IsNullOrWhiteSpace(key))
        return Results.Json(new { code = "bad_request", message = "Idempotency-Key is required", traceId }, statusCode: 400);

    using var reader = new StreamReader(ctx.Request.Body);
    var raw = await reader.ReadToEndAsync();
    var hash = Sha256(raw.Trim());
    JsonDocument doc;
    try { doc = JsonDocument.Parse(raw); }
    catch { return Results.Json(new { code = "bad_request", message = "invalid JSON", traceId }, statusCode: 400); }
    var root = doc.RootElement;
    var holdId = root.TryGetProperty("holdId", out var h) ? h.GetString() ?? "" : "";
    var accountId = root.TryGetProperty("accountId", out var a) ? a.GetString() ?? "" : "";
    var amount = root.TryGetProperty("amountMinor", out var am) && am.TryGetInt64(out var v) ? v : 0;
    var currency = root.TryGetProperty("currency", out var c) ? c.GetString() ?? "" : "";
    if (holdId == "" || accountId == "" || amount <= 0 || currency is not ("IDR" or "USD" or "EUR"))
        return Results.Json(new { code = "bad_request", message = "holdId, accountId, amountMinor, currency required", traceId }, statusCode: 400);
    Activity.Current?.SetTag("hold_id", holdId).SetTag("account_id", accountId);

    await using var conn = await Open();
    await using var tx = await conn.BeginTransactionAsync();
    await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended(@k, 0))", conn, tx))
    {
        gate.Parameters.AddWithValue("k", "POST /charges:" + key);
        await gate.ExecuteNonQueryAsync();
    }

    await using (var existing = new NpgsqlCommand(
        "SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE key = @k AND endpoint = 'POST /charges' FOR UPDATE", conn, tx))
    {
        existing.Parameters.AddWithValue("k", key);
        await using var r = await existing.ExecuteReaderAsync();
        if (await r.ReadAsync())
        {
            var storedHash = r.GetString(0);
            var status = r.GetInt32(1);
            var body = r.GetString(2);
            await r.CloseAsync();
            await tx.CommitAsync();
            if (storedHash != hash)
                return Results.Json(new { code = "idempotency_conflict", message = "same key with different payload", traceId }, statusCode: 409);
            return Results.Content(body, "application/json", Encoding.UTF8, status);
        }
    }

    var chargeId = Uuid7();
    int statusCode;
    string responseJson;
    if (accountId.StartsWith("decline", StringComparison.OrdinalIgnoreCase))
    {
        statusCode = 402;
        responseJson = JsonSerializer.Serialize(new { code = "declined", message = "card declined", holdId, traceId });
    }
    else
    {
        statusCode = 201;
        responseJson = JsonSerializer.Serialize(new { chargeId, holdId, accountId, amountMinor = amount, currency, status = "SUCCEEDED", traceId });
        await using (var insertCharge = new NpgsqlCommand(
            "INSERT INTO charges (charge_id, hold_id, account_id, amount_minor, currency, status) VALUES (@id, @hold, @acct, @amt, @cur, 'SUCCEEDED')", conn, tx))
        {
            insertCharge.Parameters.AddWithValue("id", chargeId);
            insertCharge.Parameters.AddWithValue("hold", holdId);
            insertCharge.Parameters.AddWithValue("acct", accountId);
            insertCharge.Parameters.AddWithValue("amt", amount);
            insertCharge.Parameters.AddWithValue("cur", currency);
            await insertCharge.ExecuteNonQueryAsync();
        }
    }
    await using (var idem = new NpgsqlCommand(
        "INSERT INTO idempotency_keys (key, endpoint, request_hash, status_code, response_body) VALUES (@k, 'POST /charges', @h, @s, @b)", conn, tx))
    {
        idem.Parameters.AddWithValue("k", key);
        idem.Parameters.AddWithValue("h", hash);
        idem.Parameters.AddWithValue("s", statusCode);
        idem.Parameters.AddWithValue("b", responseJson);
        await idem.ExecuteNonQueryAsync();
    }
    await using (var audit = new NpgsqlCommand(
        "INSERT INTO audit_log (resource_id, actor_id, action, outcome, trace_id) VALUES (@r, @a, 'charge', @o, @t)", conn, tx))
    {
        audit.Parameters.AddWithValue("r", chargeId.ToString());
        audit.Parameters.AddWithValue("a", accountId);
        audit.Parameters.AddWithValue("o", statusCode == 201 ? "succeeded" : "declined");
        audit.Parameters.AddWithValue("t", traceId);
        await audit.ExecuteNonQueryAsync();
    }
    await using (var outbox = new NpgsqlCommand(
        "INSERT INTO outbox_event (id, type, trace_id, data) VALUES (@id, @type, @t, @d::jsonb)", conn, tx))
    {
        outbox.Parameters.AddWithValue("id", Uuid7());
        outbox.Parameters.AddWithValue("type", statusCode == 201 ? "payments.charge.succeeded" : "payments.charge.failed");
        outbox.Parameters.AddWithValue("t", traceId);
        outbox.Parameters.AddWithValue("d", JsonSerializer.Serialize(new { charge_id = chargeId.ToString(), hold_id = holdId, amount_minor = amount, currency }));
        await outbox.ExecuteNonQueryAsync();
    }
    await tx.CommitAsync();

    // The charge is committed; now drive the hold saga in inventory (ADR-0004).
    // Success confirms the hold to SOLD so a buyer who never calls confirm is
    // not charged for a seat that later expires. A decline releases the hold
    // immediately instead of waiting for the TTL sweeper. Both calls run in
    // this request's trace; transient failures are retried and, if inventory
    // stays unreachable, the hold TTL is still the safety net.
    var inventoryFactory = ctx.RequestServices.GetRequiredService<IHttpClientFactory>();
    var sagaLogger = ctx.RequestServices.GetRequiredService<ILoggerFactory>().CreateLogger("payments.saga");
    if (statusCode == 201)
        await SyncInventory(inventoryFactory, "POST", $"/holds/{holdId}/confirm", $"charge-confirm-{chargeId}", sagaLogger);
    else
        await SyncInventory(inventoryFactory, "POST", $"/holds/{holdId}/release", $"charge-release-{chargeId}", sagaLogger);
    return Results.Content(responseJson, "application/json", Encoding.UTF8, statusCode);
});

// Calls inventory's confirm/release endpoint with a deterministic
// idempotency key. Any non-5xx answer (200/204/404/409) is final; 5xx and
// transport errors are retried with a short backoff.
async Task SyncInventory(IHttpClientFactory factory, string method, string path, string idemKey, ILogger logger)
{
    var client = factory.CreateClient("inventory");
    for (var attempt = 1; attempt <= 3; attempt++)
    {
        try
        {
            using var req = new HttpRequestMessage(new HttpMethod(method), path);
            req.Headers.TryAddWithoutValidation("Idempotency-Key", idemKey);
            using var res = await client.SendAsync(req);
            if ((int)res.StatusCode < 500) return;
        }
        catch (Exception ex)
        {
            if (attempt == 3)
                logger.LogWarning(ex, "inventory saga call {Method} {Path} failed after {Attempts} attempts", method, path, attempt);
            continue;
        }
        if (attempt < 3) await Task.Delay(150 * attempt);
    }
}

app.MapPost("/refunds", async (HttpContext ctx) =>
{
    var traceId = (string)ctx.Items["traceId"]!;
    var key = ctx.Request.Headers["Idempotency-Key"].ToString();
    if (string.IsNullOrWhiteSpace(key))
        return Results.Json(new { code = "bad_request", message = "Idempotency-Key is required", traceId }, statusCode: 400);
    using var reader = new StreamReader(ctx.Request.Body);
    var raw = await reader.ReadToEndAsync();
    var hash = Sha256(raw.Trim());
    JsonDocument doc;
    try { doc = JsonDocument.Parse(raw); }
    catch { return Results.Json(new { code = "bad_request", message = "invalid JSON", traceId }, statusCode: 400); }
    var chargeRaw = doc.RootElement.TryGetProperty("chargeId", out var cr) ? cr.GetString() ?? "" : "";
    var reason = doc.RootElement.TryGetProperty("reason", out var rr) ? rr.GetString() ?? "" : "";
    if (!Guid.TryParse(chargeRaw, out var chargeId) || reason == "")
        return Results.Json(new { code = "bad_request", message = "chargeId and reason required", traceId }, statusCode: 400);

    await using var conn = await Open();
    await using var tx = await conn.BeginTransactionAsync();
    await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended(@k, 0))", conn, tx))
    {
        gate.Parameters.AddWithValue("k", "POST /refunds:" + key);
        await gate.ExecuteNonQueryAsync();
    }
    await using (var existing = new NpgsqlCommand(
        "SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE key = @k AND endpoint = 'POST /refunds' FOR UPDATE", conn, tx))
    {
        existing.Parameters.AddWithValue("k", key);
        await using var r = await existing.ExecuteReaderAsync();
        if (await r.ReadAsync())
        {
            var storedHash = r.GetString(0);
            var status = r.GetInt32(1);
            var body = r.GetString(2);
            await r.CloseAsync();
            await tx.CommitAsync();
            if (storedHash != hash)
                return Results.Json(new { code = "idempotency_conflict", message = "same key with different payload", traceId }, statusCode: 409);
            return Results.Content(body, "application/json", Encoding.UTF8, status);
        }
    }

    string currency;
    long amount;
    await using (var charge = new NpgsqlCommand("SELECT amount_minor, currency, status FROM charges WHERE charge_id = @id FOR UPDATE", conn, tx))
    {
        charge.Parameters.AddWithValue("id", chargeId);
        await using var r = await charge.ExecuteReaderAsync();
        if (!await r.ReadAsync())
        {
            await r.CloseAsync();
            await tx.RollbackAsync();
            return Results.Json(new { code = "not_found", message = "unknown charge", traceId }, statusCode: 404);
        }
        amount = r.GetInt64(0);
        currency = r.GetString(1);
        var status = r.GetString(2);
        await r.CloseAsync();
        if (status == "REFUNDED")
        {
            await tx.RollbackAsync();
            return Results.Json(new { code = "already_refunded", message = "charge already refunded", traceId }, statusCode: 409);
        }
    }
    var refundId = Uuid7();
    await using (var cmd = new NpgsqlCommand("UPDATE charges SET status = 'REFUNDED' WHERE charge_id = @id", conn, tx))
    {
        cmd.Parameters.AddWithValue("id", chargeId);
        await cmd.ExecuteNonQueryAsync();
    }
    await using (var cmd = new NpgsqlCommand("INSERT INTO refunds (refund_id, charge_id, amount_minor, currency, reason) VALUES (@rid, @cid, @amt, @cur, @reason)", conn, tx))
    {
        cmd.Parameters.AddWithValue("rid", refundId);
        cmd.Parameters.AddWithValue("cid", chargeId);
        cmd.Parameters.AddWithValue("amt", amount);
        cmd.Parameters.AddWithValue("cur", currency);
        cmd.Parameters.AddWithValue("reason", reason);
        await cmd.ExecuteNonQueryAsync();
    }
    var response = JsonSerializer.Serialize(new { refundId, chargeId, amountMinor = amount, currency, reason, traceId });
    await using (var idem = new NpgsqlCommand(
        "INSERT INTO idempotency_keys (key, endpoint, request_hash, status_code, response_body) VALUES (@k, 'POST /refunds', @h, 201, @b)", conn, tx))
    {
        idem.Parameters.AddWithValue("k", key);
        idem.Parameters.AddWithValue("h", hash);
        idem.Parameters.AddWithValue("b", response);
        await idem.ExecuteNonQueryAsync();
    }
    await tx.CommitAsync();
    return Results.Content(response, "application/json", Encoding.UTF8, 201);
});

app.MapGet("/promoters/{promoterId}/settlements", async (string promoterId, string? period) =>
{
    await using var conn = await Open();
    await using var cmd = new NpgsqlCommand(@"
SELECT COALESCE(SUM(amount_minor), 0)::bigint, COALESCE(MAX(currency), 'IDR')
FROM charges
WHERE promoter_id = @p AND status = 'SUCCEEDED'
  AND (@period IS NULL OR to_char(created_at, 'YYYY-MM') = @period)", conn);
    cmd.Parameters.AddWithValue("p", promoterId);
    cmd.Parameters.AddWithValue("period", (object?)period ?? DBNull.Value);
    await using var r = await cmd.ExecuteReaderAsync();
    await r.ReadAsync();
    var gross = r.GetInt64(0);
    var currency = r.GetString(1);
    var fees = gross * 5 / 100;
    return Results.Json(new { promoterId, grossMinor = gross, feesMinor = fees, netMinor = gross - fees, currency });
});

app.MapGet("/audit/{resourceId}", async (string resourceId) =>
{
    await using var conn = await Open();
    await using var cmd = new NpgsqlCommand(
        "SELECT at, actor_id, action, outcome FROM audit_log WHERE resource_id = @r ORDER BY at", conn);
    cmd.Parameters.AddWithValue("r", resourceId);
    var rows = new List<object>();
    await using var r = await cmd.ExecuteReaderAsync();
    while (await r.ReadAsync())
        rows.Add(new { at = r.GetDateTime(0), actorId = r.GetString(1), action = r.GetString(2), outcome = r.GetString(3) });
    return Results.Json(rows);
});

await EnsureSchema();
app.Run();
