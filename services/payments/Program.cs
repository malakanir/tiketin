using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Npgsql;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using OpenTelemetry.Exporter;
using OpenTelemetry.Metrics;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;
using Payments;

var builder = WebApplication.CreateBuilder(args);

var connString = Environment.GetEnvironmentVariable("ConnectionStrings__Default")
    ?? "Host=localhost;Database=payments;Username=payments_app;Password=payments_app";
// Cap the pool below Postgres max_connections (100) so a retry storm waits in
// the app pool instead of failing with "too many clients already".
connString = new NpgsqlConnectionStringBuilder(connString) { MaxPoolSize = 40, Timeout = 15 }.ConnectionString;
var inventoryUrl = Environment.GetEnvironmentVariable("INVENTORY_URL") ?? "http://localhost:8002";
// Identity (ADR-0008 control 1): short-lived HS256 access tokens scoped to
// this service, opaque refresh tokens stored hashed, and an admin key for
// bootstrapping accounts and disabling them on offboarding.
var jwtSecret = Environment.GetEnvironmentVariable("PAYMENTS_JWT_SECRET") ?? "dev-jwt-secret-change-me";
var adminKey = Environment.GetEnvironmentVariable("PAYMENTS_ADMIN_KEY") ?? "dev-admin-key";
var refreshTtlSeconds = int.TryParse(Environment.GetEnvironmentVariable("PAYMENTS_REFRESH_TOKEN_TTL_SECONDS"), out var rt) && rt > 0 ? rt : 43200;
var securityEventKey = Environment.GetEnvironmentVariable("SECURITY_EVENT_KEY") ?? "dev-security-event-key";
var burstMinimum = int.TryParse(Environment.GetEnvironmentVariable("SECURITY_BURST_MIN_RESOURCES"), out var bm) && bm >= 2 ? bm : 10;
var impossibleTravelSeconds = int.TryParse(Environment.GetEnvironmentVariable("SECURITY_IMPOSSIBLE_TRAVEL_SECONDS"), out var it) && it > 0 ? it : 7200;
var oidc = OidcSettings.Load(builder.Configuration);
var inventoryChargeKey = Environment.GetEnvironmentVariable("INVENTORY_CHARGE_KEY")
    ?? (oidc.Enabled ? "" : "dev-inventory-charge-key");
if (oidc.Enabled && (inventoryChargeKey.Length < 32
    || (!oidc.TestFixture && inventoryChargeKey == "dev-inventory-charge-key")))
    throw new InvalidOperationException("OIDC requires a secret INVENTORY_CHARGE_KEY of at least 32 characters");
if (oidc.Enabled)
{
    builder.Services.AddAuthentication(OidcSettings.Scheme).AddJwtBearer(OidcSettings.Scheme, options =>
    {
        options.RequireHttpsMetadata = !oidc.TestFixture;
        options.MetadataAddress = oidc.MetadataAddress;
        options.MapInboundClaims = false;
        options.TokenValidationParameters = OidcSettings.TokenValidation(oidc);
        options.Configuration = oidc.FixtureConfiguration();
        // Never log bearer tokens, IdP responses or signing-key material.
        options.Events = new JwtBearerEvents { OnAuthenticationFailed = _ => Task.CompletedTask };
    });
}

// Tracing (ADR-0009): inbound HTTP server spans, outbound HttpClient spans for
// the inventory saga calls, exported over OTLP/HTTP when an endpoint is set.
var otelEndpoint = Environment.GetEnvironmentVariable("OTEL_EXPORTER_OTLP_ENDPOINT");
builder.Services.AddOpenTelemetry()
    .ConfigureResource(r => r.AddService("payments"))
    .WithTracing(tracing =>
    {
        tracing.AddAspNetCoreInstrumentation();
        tracing.AddHttpClientInstrumentation();
        tracing.AddSource(InventorySaga.ActivitySourceName);
        tracing.AddSource(PaymentOutboxRelay.ActivitySourceName);
        if (!string.IsNullOrWhiteSpace(otelEndpoint))
        {
            tracing.AddOtlpExporter(o =>
            {
                o.Endpoint = new Uri(otelEndpoint.TrimEnd('/') + "/v1/traces");
                o.Protocol = OtlpExportProtocol.HttpProtobuf;
            });
        }
    });
builder.Services.AddSingleton<PaymentDomainMetrics>();
builder.Services.AddOpenTelemetry().WithMetrics(metrics =>
{
    metrics.AddMeter(PaymentDomainMetrics.MeterName);
    if (!string.IsNullOrWhiteSpace(otelEndpoint))
        metrics.AddOtlpExporter(o =>
        {
            o.Endpoint = new Uri(otelEndpoint.TrimEnd('/') + "/v1/metrics");
            o.Protocol = OtlpExportProtocol.HttpProtobuf;
        });
});
builder.Services.AddHttpClient("inventory", c =>
{
    c.BaseAddress = new Uri(inventoryUrl);
    c.Timeout = TimeSpan.FromSeconds(3);
});

// Best-effort delivery is synchronous, while the committed database operation
// guarantees recovery if this process terminates before an inventory response.
builder.Services.AddSingleton(services => new InventorySaga(
    connString,
    services.GetRequiredService<IHttpClientFactory>(),
    services.GetRequiredService<ILogger<InventorySaga>>(),
    inventoryChargeKey));
builder.Services.AddHostedService<InventorySaga>(services => services.GetRequiredService<InventorySaga>());
builder.Services.AddHostedService(services => new PaymentOutboxRelay(
    connString,
    Environment.GetEnvironmentVariable("NATS_URL") ?? "nats://localhost:4222",
    services.GetRequiredService<ILogger<PaymentOutboxRelay>>()));
var app = builder.Build();

async Task<NpgsqlConnection> Open()
{
    var conn = new NpgsqlConnection(connString);
    await conn.OpenAsync();
    return conn;
}

static string TraceId(HttpContext ctx) => (string)ctx.Items["traceId"]!;

static bool FixedTimeEquals(string a, string b)
{
    var x = Encoding.UTF8.GetBytes(a);
    var y = Encoding.UTF8.GetBytes(b);
    return x.Length == y.Length && CryptographicOperations.FixedTimeEquals(x, y);
}

// Every read of a private object writes an audit row (ADR-0008 control 4).
async Task WriteAudit(NpgsqlConnection conn, string resourceId, string actorId, string action, string outcome, string traceId)
{
    await using var cmd = new NpgsqlCommand(
        "INSERT INTO audit_log (resource_id, actor_id, action, outcome, trace_id) VALUES (@r, @a, @action, @o, @t)", conn);
    cmd.Parameters.AddWithValue("r", resourceId);
    cmd.Parameters.AddWithValue("a", actorId);
    cmd.Parameters.AddWithValue("action", action);
    cmd.Parameters.AddWithValue("o", outcome);
    cmd.Parameters.AddWithValue("t", traceId);
    await cmd.ExecuteNonQueryAsync();
}

async Task<AccountRow?> FindAccount(NpgsqlConnection conn, NpgsqlTransaction? tx, string accountId)
{
    await using var cmd = new NpgsqlCommand(
        "SELECT account_id, role, promoter_id, disabled, token_version FROM accounts WHERE account_id = @a", conn, tx);
    cmd.Parameters.AddWithValue("a", accountId);
    await using var r = await cmd.ExecuteReaderAsync();
    if (!await r.ReadAsync()) return null;
    return new AccountRow(r.GetString(0), r.GetString(1), r.IsDBNull(2) ? null : r.GetString(2), r.GetBoolean(3), r.GetInt32(4));
}

async Task<TokenPair> IssueTokens(NpgsqlConnection conn, NpgsqlTransaction? tx, AccountRow account, DateTimeOffset now)
{
    var access = Jwt.IssueAccessToken(jwtSecret, account, now);
    var refresh = Jwt.NewRefreshToken();
    var refreshExpires = now.AddSeconds(refreshTtlSeconds);
    await using var cmd = new NpgsqlCommand(
        "INSERT INTO refresh_tokens (token_hash, account_id, expires_at) VALUES (@h, @a, @e)", conn, tx);
    cmd.Parameters.AddWithValue("h", Jwt.Sha256Hex(refresh));
    cmd.Parameters.AddWithValue("a", account.AccountId);
    cmd.Parameters.AddWithValue("e", refreshExpires.UtcDateTime);
    await cmd.ExecuteNonQueryAsync();
    return new TokenPair(access, "Bearer", Jwt.AccessTtlSeconds, refresh, refreshExpires.ToString("o"));
}

// Verifies the bearer token's signature/claims and then the account state in
// Postgres. Development token_version revokes access immediately; external
// OIDC relies on a disabled account, its short token TTL, and IdP revocation.
async Task<(AccountRow? Account, IResult? Failure)> Authenticate(HttpContext ctx, NpgsqlConnection conn, NpgsqlTransaction? tx = null)
{
    var traceId = TraceId(ctx);
    IResult Unauthorized(string message = "valid bearer token required") =>
        Results.Json(new { code = "unauthorized", message, traceId }, statusCode: 401);
    var header = ctx.Request.Headers.Authorization.ToString();
    var token = header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) ? header[7..].Trim() : "";
    if (token.Length == 0) return (null, Unauthorized());
    AccountRow? account;
    if (oidc.Enabled)
    {
        var result = await ctx.AuthenticateAsync(OidcSettings.Scheme);
        if (!result.Succeeded || result.Principal is null) return (null, Unauthorized());
        var subject = result.Principal.FindFirst("sub")?.Value ?? "";
        if (string.IsNullOrEmpty(subject)) return (null, Unauthorized());
        account = await FindAccount(conn, tx, subject);
        if (account is null || account.Disabled) return (null, Unauthorized("token revoked or account disabled"));
        var identityFailure = oidc.ValidateIdentity(account, result.Principal);
        if (identityFailure == "mfa_required")
            return (null, Results.Json(new { code = "mfa_required", message = "operator authentication requires MFA", traceId }, statusCode: 403));
        if (identityFailure is not null) return (null, Unauthorized());
    }
    else
    {
        if (!Jwt.TryVerifyAccessToken(jwtSecret, token, DateTimeOffset.UtcNow, out var claims))
            return (null, Unauthorized());
        account = await FindAccount(conn, tx, claims.Subject);
        if (account is null || account.Disabled || account.TokenVersion != claims.TokenVersion)
            return (null, Unauthorized("token revoked or account disabled"));
    }
    return (account, null);
}

// Admin surface: a development-only bootstrap X-Admin-Key or an admin bearer token.
async Task<IResult?> RequireAdmin(HttpContext ctx, NpgsqlConnection conn)
{
    var key = ctx.Request.Headers["X-Admin-Key"].ToString();
    if (!oidc.Enabled && key.Length > 0 && FixedTimeEquals(key, adminKey)) return null;
    var (account, failure) = await Authenticate(ctx, conn);
    if (failure is not null) return failure;
    if (account!.Role != "admin")
        return Results.Json(new { code = "forbidden", message = "admin role required", traceId = TraceId(ctx) }, statusCode: 403);
    return null;
}

static async Task<string> ReadBody(HttpContext ctx)
{
    using var reader = new StreamReader(ctx.Request.Body);
    return await reader.ReadToEndAsync() ?? "";
}

async Task EnsureSchema()
{
    for (var attempt = 0; attempt < 30; attempt++)
    {
        try
        {
            await using var conn = await Open();
            await using var cmd = new NpgsqlCommand(InventorySaga.SqlSchema + @"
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
    parent_span_id char(16),
    data jsonb NOT NULL,
    published boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS security_events (
    id bigserial PRIMARY KEY,
    account_id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('unpublished_read','staff_location')),
    resource_id text,
    country_code char(2),
    occurred_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS security_events_account_time_idx ON security_events (account_id, kind, occurred_at);
ALTER TABLE outbox_event ADD COLUMN IF NOT EXISTS parent_span_id char(16);
CREATE TABLE IF NOT EXISTS security_rule_baselines (
    account_id text NOT NULL,
    rule text NOT NULL,
    maximum bigint NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, rule)
);
CREATE TABLE IF NOT EXISTS security_alerts (
    alert_id uuid PRIMARY KEY,
    account_id text NOT NULL,
    rule text NOT NULL,
    details jsonb NOT NULL,
    window_start timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (account_id, rule, window_start)
);
CREATE TABLE IF NOT EXISTS accounts (
    account_id text PRIMARY KEY,
    role text NOT NULL CHECK (role IN ('buyer','promoter','admin')),
    promoter_id text,
    disabled boolean NOT NULL DEFAULT false,
    token_version integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS refresh_tokens (
    token_hash text PRIMARY KEY,
    account_id text NOT NULL REFERENCES accounts(account_id),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refresh_tokens_account_idx ON refresh_tokens (account_id);", conn);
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

// ------------------------------------------------------------------ identity
// ADR-0008 controls 1 and 2. Bootstrap a synthetic account (buyer, promoter or
// admin) is supported locally; OIDC mode uses the external provider instead.
// a known account id for short-lived tokens. Disabling an account bumps
// token_version for development; OIDC checks account state and IdP MFA.

app.MapPost("/accounts", async (HttpContext ctx) =>
{
    var traceId = TraceId(ctx);
    await using var conn = await Open();
    var denied = await RequireAdmin(ctx, conn);
    if (denied is not null) return denied;

    JsonDocument doc;
    try { doc = JsonDocument.Parse(await ReadBody(ctx)); }
    catch { return Results.Json(new { code = "bad_request", message = "invalid JSON", traceId }, statusCode: 400); }
    var root = doc.RootElement;
    var role = root.TryGetProperty("role", out var rl) && rl.ValueKind == JsonValueKind.String ? rl.GetString() ?? "" : "buyer";
    if (role is not ("buyer" or "promoter" or "admin"))
        return Results.Json(new { code = "bad_request", message = "role must be buyer, promoter or admin", traceId }, statusCode: 400);
    var promoterId = root.TryGetProperty("promoterId", out var pi) && pi.ValueKind == JsonValueKind.String ? pi.GetString() : null;
    if (role == "promoter" && string.IsNullOrWhiteSpace(promoterId))
        return Results.Json(new { code = "bad_request", message = "promoterId is required for promoter accounts", traceId }, statusCode: 400);
    var accountId = root.TryGetProperty("accountId", out var ai) && ai.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(ai.GetString())
        ? ai.GetString()! : Uuid7().ToString();
    try
    {
        await using var insert = new NpgsqlCommand(
            "INSERT INTO accounts (account_id, role, promoter_id) VALUES (@a, @r, @p)", conn);
        insert.Parameters.AddWithValue("a", accountId);
        insert.Parameters.AddWithValue("r", role);
        insert.Parameters.AddWithValue("p", (object?)promoterId ?? DBNull.Value);
        await insert.ExecuteNonQueryAsync();
    }
    catch (PostgresException ex) when (ex.SqlState == "23505")
    {
        return Results.Json(new { code = "conflict", message = "account already exists", traceId }, statusCode: 409);
    }
    await WriteAudit(conn, accountId, "admin", "account.create", "allowed", traceId);
    return Results.Json(new { accountId, role, promoterId, traceId }, statusCode: 201);
});

app.MapPost("/identity/admissions", async (HttpContext ctx) =>
{
    // Edge cannot use X-Account-Id as proof of an external identity. Payments
    // validates the bearer signature, claims and current database account,
    // then returns only the subject needed to bind an inventory admission.
    await using var conn = await Open();
    var (account, failure) = await Authenticate(ctx, conn);
    if (failure is not null) return failure;
    if (account!.Role != "buyer")
        return Results.Json(new { code = "forbidden", message = "buyer role required", traceId = TraceId(ctx) }, statusCode: 403);
    return Results.Ok(new { accountId = account.AccountId });
});

app.MapPost("/internal/buyer-token", async (HttpContext ctx) =>
{
    var traceId = TraceId(ctx);
    if (oidc.Enabled || Environment.GetEnvironmentVariable("DEV_BUYER_IDENTITY_ENABLED") != "1")
        return Results.Json(new { code = "not_found", message = "not found", traceId }, statusCode: 404);
    if (!FixedTimeEquals(ctx.Request.Headers["X-Admin-Key"].ToString(), adminKey))
        return Results.Json(new { code = "unauthorized", message = "internal key required", traceId }, statusCode: 401);
    var accountId = ctx.Request.Headers["X-Account-Id"].ToString().Trim();
    if (accountId.Length is < 1 or > 200)
        return Results.Json(new { code = "bad_request", message = "valid X-Account-Id required", traceId }, statusCode: 400);
    await using var conn = await Open();
    await using var tx = await conn.BeginTransactionAsync();
    var existingAccount = await FindAccount(conn, tx, accountId);
    await using (var create = new NpgsqlCommand("INSERT INTO accounts (account_id, role) VALUES (@a, 'buyer') ON CONFLICT (account_id) DO NOTHING", conn, tx))
    {
        create.Parameters.AddWithValue("a", accountId);
        await create.ExecuteNonQueryAsync();
    }
    var account = await FindAccount(conn, tx, accountId);
    if (existingAccount is null)
        await WriteAudit(conn, accountId, "edge", "account.bootstrap", "allowed", traceId);
    if (account is null || account.Role != "buyer" || account.Disabled)
        return Results.Json(new { code = "forbidden", message = "active buyer account required", traceId }, statusCode: 403);
    var accessToken = Jwt.IssueAccessToken(jwtSecret, account, DateTimeOffset.UtcNow);
    await tx.CommitAsync();
    await WriteAudit(conn, accountId, "edge", "buyer.token.issue", "issued", traceId);
    return Results.Ok(new { accessToken, tokenType = "Bearer", expiresIn = Jwt.AccessTtlSeconds });
});

app.MapPost("/auth/token", async (HttpContext ctx) =>
{
    var traceId = TraceId(ctx);
    if (oidc.Enabled)
        return Results.Json(new { code = "not_found", message = "not found", traceId }, statusCode: 404);
    string accountId;
    string? countryCode = ctx.Request.Headers["X-Country-Code"].ToString();
    try
    {
        using var doc = JsonDocument.Parse(await ReadBody(ctx));
        accountId = doc.RootElement.TryGetProperty("accountId", out var a) ? a.GetString() ?? "" : "";
        if (string.IsNullOrWhiteSpace(countryCode))
            countryCode = doc.RootElement.TryGetProperty("countryCode", out var cc) ? cc.GetString() : null;
    }
    catch { return Results.Json(new { code = "bad_request", message = "invalid JSON", traceId }, statusCode: 400); }
    if (accountId == "") return Results.Json(new { code = "bad_request", message = "accountId is required", traceId }, statusCode: 400);
    countryCode = countryCode?.Trim().ToUpperInvariant();
    if (!string.IsNullOrEmpty(countryCode) && (countryCode.Length != 2 || !countryCode.All(char.IsAsciiLetter)))
        return Results.Json(new { code = "bad_request", message = "countryCode must be an ISO 3166-1 alpha-2 code", traceId }, statusCode: 400);

    await using var conn = await Open();
    var account = await FindAccount(conn, null, accountId);
    if (account is null || account.Disabled)
    {
        await WriteAudit(conn, accountId, accountId, "token.issue", "denied", traceId);
        return account is { Disabled: true }
            ? Results.Json(new { code = "account_disabled", message = "account is disabled", traceId }, statusCode: 403)
            : Results.Json(new { code = "invalid_credentials", message = "unknown account", traceId }, statusCode: 401);
    }
    var now = DateTimeOffset.UtcNow;
    if (account.Role is "promoter" or "admin" && !string.IsNullOrEmpty(countryCode))
        await AnomalyDetection.Record(conn, accountId, AnomalyDetection.StaffLocation, null, countryCode, now, burstMinimum, impossibleTravelSeconds);
    var pair = await IssueTokens(conn, null, account, now);
    await WriteAudit(conn, accountId, accountId, "token.issue", "issued", traceId);
    return Results.Json(pair);
});

app.MapPost("/auth/refresh", async (HttpContext ctx) =>
{
    var traceId = TraceId(ctx);
    if (oidc.Enabled)
        return Results.Json(new { code = "not_found", message = "not found", traceId }, statusCode: 404);
    string refreshToken;
    try
    {
        using var doc = JsonDocument.Parse(await ReadBody(ctx));
        refreshToken = doc.RootElement.TryGetProperty("refreshToken", out var r) ? r.GetString() ?? "" : "";
    }
    catch { return Results.Json(new { code = "bad_request", message = "invalid JSON", traceId }, statusCode: 400); }
    if (refreshToken == "") return Results.Json(new { code = "bad_request", message = "refreshToken is required", traceId }, statusCode: 400);

    var hash = Jwt.Sha256Hex(refreshToken);
    await using var conn = await Open();
    await using var tx = await conn.BeginTransactionAsync();
    string? accountId = null;
    string? role = null;
    string? promoterId = null;
    bool disabled = false;
    int tokenVersion = 0;
    DateTime expiresAt = default;
    bool revoked = false;
    await using (var cmd = new NpgsqlCommand(@"
SELECT rt.account_id, a.role, a.promoter_id, a.disabled, a.token_version, rt.expires_at, rt.revoked_at
FROM refresh_tokens rt JOIN accounts a ON a.account_id = rt.account_id
WHERE rt.token_hash = @h FOR UPDATE OF rt", conn, tx))
    {
        cmd.Parameters.AddWithValue("h", hash);
        await using var r = await cmd.ExecuteReaderAsync();
        if (await r.ReadAsync())
        {
            accountId = r.GetString(0);
            role = r.GetString(1);
            promoterId = r.IsDBNull(2) ? null : r.GetString(2);
            disabled = r.GetBoolean(3);
            tokenVersion = r.GetInt32(4);
            expiresAt = r.GetDateTime(5);
            revoked = !r.IsDBNull(6);
        }
    }
    if (accountId is null)
    {
        await tx.RollbackAsync();
        return Results.Json(new { code = "invalid_refresh", message = "unknown refresh token", traceId }, statusCode: 401);
    }
    if (revoked)
    {
        // Reuse of an already-rotated token: revoke the whole account family.
        await using (var revokeAll = new NpgsqlCommand(
            "UPDATE refresh_tokens SET revoked_at = now() WHERE account_id = @a AND revoked_at IS NULL", conn, tx))
        {
            revokeAll.Parameters.AddWithValue("a", accountId);
            await revokeAll.ExecuteNonQueryAsync();
        }
        await tx.CommitAsync();
        await WriteAudit(conn, accountId, accountId, "token.refresh", "reuse_detected", traceId);
        return Results.Json(new { code = "invalid_refresh", message = "refresh token already used or revoked", traceId }, statusCode: 401);
    }
    if (disabled || expiresAt <= DateTime.UtcNow)
    {
        var outcome = disabled ? "account_disabled" : "expired";
        await tx.RollbackAsync();
        await WriteAudit(conn, accountId, accountId, "token.refresh", outcome, traceId);
        return Results.Json(new { code = disabled ? "account_disabled" : "invalid_refresh", message = "refresh token not usable", traceId }, statusCode: 401);
    }
    await using (var rotate = new NpgsqlCommand(
        "UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = @h", conn, tx))
    {
        rotate.Parameters.AddWithValue("h", hash);
        await rotate.ExecuteNonQueryAsync();
    }
    var account = new AccountRow(accountId, role!, promoterId, disabled, tokenVersion);
    var pair = await IssueTokens(conn, tx, account, DateTimeOffset.UtcNow);
    await tx.CommitAsync();
    await WriteAudit(conn, accountId, accountId, "token.refresh", "issued", traceId);
    return Results.Json(pair);
});

app.MapPost("/accounts/{accountId}/disable", async (HttpContext ctx, string accountId) =>
{
    var traceId = TraceId(ctx);
    await using var conn = await Open();
    var denied = await RequireAdmin(ctx, conn);
    if (denied is not null) return denied;
    await using var tx = await conn.BeginTransactionAsync();
    int tokenVersion;
    await using (var disable = new NpgsqlCommand(
        "UPDATE accounts SET disabled = true, token_version = token_version + 1 WHERE account_id = @a RETURNING token_version", conn, tx))
    {
        disable.Parameters.AddWithValue("a", accountId);
        var result = await disable.ExecuteScalarAsync();
        if (result is null) { await tx.RollbackAsync(); return Results.Json(new { code = "not_found", message = "unknown account", traceId }, statusCode: 404); }
        tokenVersion = Convert.ToInt32(result);
    }
    await using (var revoke = new NpgsqlCommand(
        "UPDATE refresh_tokens SET revoked_at = now() WHERE account_id = @a AND revoked_at IS NULL", conn, tx))
    {
        revoke.Parameters.AddWithValue("a", accountId);
        await revoke.ExecuteNonQueryAsync();
    }
    await tx.CommitAsync();
    await WriteAudit(conn, accountId, "admin", "account.disable", "revoked", traceId);
    return Results.Json(new { accountId, disabled = true, tokenVersion, traceId });
});

// Internal edge-to-payments observations (ADR-0008 control 5). Responses stay
// out of the request path: edge queues events after the catalog reply.
app.MapPost("/internal/security/events", async (HttpContext ctx) =>
{
    var traceId = TraceId(ctx);
    var suppliedKey = ctx.Request.Headers["X-Security-Event-Key"].ToString();
    if (suppliedKey.Length == 0 || !FixedTimeEquals(suppliedKey, securityEventKey))
        return Results.Json(new { code = "unauthorized", message = "valid security event key required", traceId }, statusCode: 401);

    string accountId, kind, resourceId, countryCode;
    DateTimeOffset observedAt;
    try
    {
        using var doc = JsonDocument.Parse(await ReadBody(ctx));
        var root = doc.RootElement;
        accountId = root.TryGetProperty("accountId", out var a) ? a.GetString()?.Trim() ?? "" : "";
        kind = root.TryGetProperty("type", out var k) ? k.GetString() ?? "" : "";
        resourceId = root.TryGetProperty("resourceId", out var r) ? r.GetString()?.Trim() ?? "" : "";
        countryCode = root.TryGetProperty("countryCode", out var c) ? c.GetString()?.Trim().ToUpperInvariant() ?? "" : "";
        observedAt = root.TryGetProperty("observedAt", out var o) && o.TryGetDateTimeOffset(out var parsed) ? parsed : DateTimeOffset.UtcNow;
    }
    catch { return Results.Json(new { code = "bad_request", message = "invalid JSON", traceId }, statusCode: 400); }

    if (accountId.Length is < 1 or > 200 || observedAt > DateTimeOffset.UtcNow.AddMinutes(5))
        return Results.Json(new { code = "bad_request", message = "valid accountId and observedAt are required", traceId }, statusCode: 400);
    if (kind == AnomalyDetection.UnpublishedRead && (resourceId.Length is < 1 or > 200 || countryCode.Length != 0))
        return Results.Json(new { code = "bad_request", message = "unpublished_read requires resourceId", traceId }, statusCode: 400);
    if (kind == AnomalyDetection.StaffLocation && (countryCode.Length != 2 || !countryCode.All(char.IsAsciiLetter) || resourceId.Length != 0))
        return Results.Json(new { code = "bad_request", message = "staff_location requires an alpha-2 countryCode", traceId }, statusCode: 400);
    if (kind is not (AnomalyDetection.UnpublishedRead or AnomalyDetection.StaffLocation))
        return Results.Json(new { code = "bad_request", message = "unknown security event type", traceId }, statusCode: 400);

    await using var conn = await Open();
    await AnomalyDetection.Record(conn, accountId, kind, resourceId.Length > 0 ? resourceId : null,
        countryCode.Length > 0 ? countryCode : null, observedAt, burstMinimum, impossibleTravelSeconds);
    return Results.Json(new { accepted = true, traceId }, statusCode: 202);
});

app.MapGet("/security/alerts", async (HttpContext ctx, string? accountId) =>
{
    var traceId = TraceId(ctx);
    await using var conn = await Open();
    var denied = await RequireAdmin(ctx, conn);
    if (denied is not null) return denied;

    await using var cmd = new NpgsqlCommand(@"
SELECT alert_id, account_id, rule, details::text, created_at FROM security_alerts
WHERE @a::text IS NULL OR account_id = @a::text
ORDER BY created_at DESC LIMIT 200", conn);
    cmd.Parameters.AddWithValue("a", (object?)accountId ?? DBNull.Value);
    var rows = new List<object>();
    await using var reader = await cmd.ExecuteReaderAsync();
    while (await reader.ReadAsync())
    {
        rows.Add(new
        {
            alertId = reader.GetGuid(0),
            accountId = reader.GetString(1),
            rule = reader.GetString(2),
            details = JsonDocument.Parse(reader.GetString(3)).RootElement.Clone(),
            createdAt = reader.GetFieldValue<DateTimeOffset>(4),
        });
    }
    return Results.Json(rows);
});

app.MapPost("/charges", async (HttpContext ctx) =>
{
    var traceId = (string)ctx.Items["traceId"]!;
    await using var conn = await Open();
    var (account, authFailure) = await Authenticate(ctx, conn);
    if (authFailure is not null) return authFailure;
    if (account!.Role != "buyer")
        return Results.Json(new { code = "forbidden", message = "buyer role required", traceId }, statusCode: 403);
    var accountId = account.AccountId;
    var key = ctx.Request.Headers["Idempotency-Key"].ToString();
    if (string.IsNullOrWhiteSpace(key))
        return Results.Json(new { code = "bad_request", message = "Idempotency-Key is required", traceId }, statusCode: 400);

    using var reader = new StreamReader(ctx.Request.Body);
    var raw = await reader.ReadToEndAsync();
    // Scope keys to the verified subject, not a caller-supplied account field.
    JsonDocument doc;
    try { doc = JsonDocument.Parse(raw); }
    catch { return Results.Json(new { code = "bad_request", message = "invalid JSON", traceId }, statusCode: 400); }
    var root = doc.RootElement;
    var holdId = root.TryGetProperty("holdId", out var h) ? h.GetString() ?? "" : "";
    var amount = root.TryGetProperty("amountMinor", out var am) && am.TryGetInt64(out var v) ? v : 0;
    var currency = root.TryGetProperty("currency", out var c) ? c.GetString() ?? "" : "";
    if (holdId == "" || amount <= 0 || currency is not ("IDR" or "USD" or "EUR"))
        return Results.Json(new { code = "bad_request", message = "holdId, amountMinor, currency required", traceId }, statusCode: 400);
    if (oidc.Enabled)
    {
        // Inventory accepts UUID case variants; lock, hash, persist, and proxy one
        // canonical spelling so they cannot become different purchases in payments.
        if (!Guid.TryParse(holdId, out var parsedHoldId))
            return Results.Json(new { code = "not_found", message = "unknown hold", traceId }, statusCode: 404);
        holdId = parsedHoldId.ToString();
    }
    // Inventory ownership/price is checked after idempotent replay lookup.
    var hash = Sha256(accountId + "\n" + holdId + "\n" + amount + "\n" + currency);
    Activity.Current?.SetTag("hold_id", holdId).SetTag("account_id", accountId);

    await using var tx = await conn.BeginTransactionAsync();
    await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended(@k, 0))", conn, tx))
    {
        gate.Parameters.AddWithValue("k", $"POST /charges:{accountId}:{key}");
        await gate.ExecuteNonQueryAsync();
    }
    await using (var existing = new NpgsqlCommand(
        "SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE key = @k AND endpoint = 'POST /charges' FOR UPDATE", conn, tx))
    {
        existing.Parameters.AddWithValue("k", $"{accountId}:{key}");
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

    if (oidc.Enabled)
    {
        // Serialize different keys for the same hold as well as a key replay.
        // No new uniqueness migration is imposed on existing development data.
        await using var holdGate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended(@k, 1))", conn, tx);
        holdGate.Parameters.AddWithValue("k", $"POST /charges:hold:{holdId}");
        await holdGate.ExecuteNonQueryAsync();
        var denied = await AuthorizeOidcHold(ctx, holdId, accountId, amount, currency);
        if (denied is not null) return denied;
        await using var prior = new NpgsqlCommand("SELECT 1 FROM charges WHERE hold_id = @h LIMIT 1", conn, tx);
        prior.Parameters.AddWithValue("h", holdId);
        if (await prior.ExecuteScalarAsync() is not null)
            return Results.Json(new { code = "hold_already_charged", message = "hold has already been charged", traceId }, statusCode: 409);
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
        idem.Parameters.AddWithValue("k", $"{accountId}:{key}");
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
        "INSERT INTO outbox_event (id, type, trace_id, data, parent_span_id) VALUES (@id, @type, @t, @d::jsonb, @span)", conn, tx))
    {
        outbox.Parameters.AddWithValue("id", Uuid7());
        outbox.Parameters.AddWithValue("type", statusCode == 201 ? "payments.charge.succeeded" : "payments.charge.failed");
        outbox.Parameters.AddWithValue("t", traceId);
        outbox.Parameters.AddWithValue("d", JsonSerializer.Serialize(new { charge_id = chargeId.ToString(), hold_id = holdId, amount_minor = amount, currency }));
        outbox.Parameters.AddWithValue("span", Activity.Current?.SpanId.ToString() ?? "0000000000000000");
        await outbox.ExecuteNonQueryAsync();
    }
    // The operation and the charge/outbox/audit commit atomically. Even if the
    // process is killed now, the relay recovers the exact idempotent call.
    await InventorySaga.Enqueue(conn, tx, chargeId, holdId, statusCode == 201, traceId, Activity.Current);
    await tx.CommitAsync();

    var inventorySaga = ctx.RequestServices.GetRequiredService<InventorySaga>();
    inventorySaga.Wake();
    await inventorySaga.AttemptNow(chargeId, ctx.RequestAborted);
    return Results.Content(responseJson, "application/json", Encoding.UTF8, statusCode);
});

// Inventory authenticates this service-to-service lookup separately from the
// buyer bearer. Development preserves its original charge flow; external OIDC
// never falls back when inventory, its key, or its response is unavailable.
async Task<IResult?> AuthorizeOidcHold(HttpContext ctx, string holdId, string accountId, long amount, string currency)
{
    if (!Guid.TryParse(holdId, out _))
        return Results.Json(new { code = "not_found", message = "unknown hold", traceId = TraceId(ctx) }, statusCode: 404);
    var client = ctx.RequestServices.GetRequiredService<IHttpClientFactory>().CreateClient("inventory");
    using var req = new HttpRequestMessage(HttpMethod.Get, $"/internal/holds/{Uri.EscapeDataString(holdId)}/payment-context");
    req.Headers.Add("X-Inventory-Charge-Key", inventoryChargeKey);
    try
    {
        using var res = await client.SendAsync(req);
        if (res.StatusCode == System.Net.HttpStatusCode.NotFound)
            return Results.Json(new { code = "not_found", message = "unknown hold", traceId = TraceId(ctx) }, statusCode: 404);
        if (res.StatusCode == System.Net.HttpStatusCode.Gone)
            return Results.Json(new { code = "hold_expired", message = "hold has expired", traceId = TraceId(ctx) }, statusCode: 410);
        if (res.StatusCode == System.Net.HttpStatusCode.Conflict)
            return Results.Json(new { code = "invalid_hold_state", message = "hold is not available for payment", traceId = TraceId(ctx) }, statusCode: 409);
        if (!res.IsSuccessStatusCode || res.Content.Headers.ContentLength > 16 * 1024)
            return Results.Json(new { code = "inventory_unavailable", message = "could not authorize hold", traceId = TraceId(ctx) }, statusCode: 503);
        using var payload = await JsonDocument.ParseAsync(await res.Content.ReadAsStreamAsync());
        var h = payload.RootElement;
        var owner = h.GetProperty("accountId").GetString();
        if (!string.Equals(owner, accountId, StringComparison.Ordinal))
            return Results.Json(new { code = "hold_owner_mismatch", message = "hold belongs to another buyer", traceId = TraceId(ctx) }, statusCode: 403);
        var expected = checked(h.GetProperty("quantity").GetInt64() * h.GetProperty("priceMinor").GetInt64());
        if (expected <= 0 || expected != amount)
            return Results.Json(new { code = "amount_mismatch", message = "amount does not match the hold", traceId = TraceId(ctx) }, statusCode: 400);
        if (!string.Equals(currency, "IDR", StringComparison.Ordinal))
            return Results.Json(new { code = "currency_mismatch", message = "OIDC hold prices are in IDR", traceId = TraceId(ctx) }, statusCode: 400);
        return null;
    }
    catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or System.Text.Json.JsonException or KeyNotFoundException or InvalidOperationException or OverflowException or FormatException)
    {
        var logger = ctx.RequestServices.GetRequiredService<ILoggerFactory>().CreateLogger("payments.inventory-authorization");
        logger.LogWarning(ex, "inventory payment authorization failed for trace {TraceId}", TraceId(ctx));
        return Results.Json(new { code = "inventory_unavailable", message = "could not authorize hold", traceId = TraceId(ctx) }, statusCode: 503);
    }
}

app.MapPost("/refunds", async (HttpContext ctx) =>
{
    var traceId = TraceId(ctx);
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
    var (account, authFailure) = await Authenticate(ctx, conn);
    if (authFailure is not null) return authFailure;

    // Per-resource authorization (ADR-0008 control 4): only the charge's
    // promoter or an admin may refund it. A valid token for someone else gets
    // 403 and leaves an audit row.
    string? chargePromoter;
    await using (var pre = new NpgsqlCommand("SELECT promoter_id FROM charges WHERE charge_id = @id", conn))
    {
        pre.Parameters.AddWithValue("id", chargeId);
        var owner = await pre.ExecuteScalarAsync();
        if (owner is null) return Results.Json(new { code = "not_found", message = "unknown charge", traceId }, statusCode: 404);
        chargePromoter = (string)owner;
    }
    if (!(account!.Role == "admin" || (account.Role == "promoter" && account.PromoterId == chargePromoter)))
    {
        await WriteAudit(conn, chargeId.ToString(), account.AccountId, "refund", "forbidden", traceId);
        return Results.Json(new { code = "forbidden", message = "not allowed to refund this charge", traceId }, statusCode: 403);
    }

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
    await using (var audit = new NpgsqlCommand(
        "INSERT INTO audit_log (resource_id, actor_id, action, outcome, trace_id) VALUES (@r, @a, 'refund', 'refunded', @t)", conn, tx))
    {
        audit.Parameters.AddWithValue("r", chargeId.ToString());
        audit.Parameters.AddWithValue("a", account.AccountId);
        audit.Parameters.AddWithValue("t", traceId);
        await audit.ExecuteNonQueryAsync();
    }
    await using (var outbox = new NpgsqlCommand(
        "INSERT INTO outbox_event (id, type, trace_id, data) VALUES (@id, 'payments.charge.refunded', @t, @d::jsonb)", conn, tx))
    {
        outbox.Parameters.AddWithValue("id", Uuid7());
        outbox.Parameters.AddWithValue("t", traceId);
        outbox.Parameters.AddWithValue("d", JsonSerializer.Serialize(new
        {
            charge_id = chargeId.ToString(), refund_id = refundId.ToString(), amount_minor = amount, currency, reason
        }));
        await outbox.ExecuteNonQueryAsync();
    }
    await tx.CommitAsync();
    return Results.Content(response, "application/json", Encoding.UTF8, 201);
});

app.MapGet("/promoters/{promoterId}/settlements", async (HttpContext ctx, string promoterId, string? period) =>
{
    var traceId = TraceId(ctx);
    await using var conn = await Open();
    var (account, failure) = await Authenticate(ctx, conn);
    if (failure is not null) return failure;

    // Private promoter report: only that promoter or an admin may read it, and
    // every allowed or forbidden read writes an audit row (ADR-0008 control 4).
    var allowed = account!.Role == "admin" || (account.Role == "promoter" && account.PromoterId == promoterId);
    if (!allowed)
    {
        await WriteAudit(conn, promoterId, account.AccountId, "settlement.read", "forbidden", traceId);
        return Results.Json(new { code = "forbidden", message = "not allowed to read this promoter's settlement", traceId }, statusCode: 403);
    }

    await using var cmd = new NpgsqlCommand(@"
SELECT COALESCE(SUM(amount_minor), 0)::bigint, COALESCE(MAX(currency), 'IDR')
FROM charges
WHERE promoter_id = @p AND status = 'SUCCEEDED'
  AND (@period::text IS NULL OR to_char(created_at, 'YYYY-MM') = @period::text)", conn);
    cmd.Parameters.AddWithValue("p", promoterId);
    cmd.Parameters.AddWithValue("period", (object?)period ?? DBNull.Value);
    await using var r = await cmd.ExecuteReaderAsync();
    await r.ReadAsync();
    var gross = r.GetInt64(0);
    var currency = r.GetString(1);
    await r.CloseAsync();
    await WriteAudit(conn, promoterId, account.AccountId, "settlement.read", "allowed", traceId);
    var fees = gross * 5 / 100;
    return Results.Json(new { promoterId, grossMinor = gross, feesMinor = fees, netMinor = gross - fees, currency, traceId });
});

app.MapGet("/audit/{resourceId}", async (HttpContext ctx, string resourceId) =>
{
    var traceId = TraceId(ctx);
    await using var conn = await Open();
    var (account, failure) = await Authenticate(ctx, conn);
    if (failure is not null) return failure;

    // Resolve the private object to decide ownership. Unknown ids are 404, not
    // 403, so the endpoint cannot be used to enumerate resources (control 3).
    string? owner = null;
    string? promoter = null;
    var isAccount = false;
    var isPromoter = false;
    if (Guid.TryParse(resourceId, out var gid))
    {
        await using var c = new NpgsqlCommand("SELECT account_id, promoter_id FROM charges WHERE charge_id = @id", conn);
        c.Parameters.AddWithValue("id", gid);
        await using var r = await c.ExecuteReaderAsync();
        if (await r.ReadAsync()) { owner = r.GetString(0); promoter = r.GetString(1); }
    }
    if (owner is null)
    {
        var acct = await FindAccount(conn, null, resourceId);
        if (acct is not null) { owner = acct.AccountId; isAccount = true; }
    }
    if (owner is null)
    {
        // Promoter ids are private objects too (settlement reports audit against them).
        await using var c = new NpgsqlCommand("SELECT 1 FROM accounts WHERE promoter_id = @p LIMIT 1", conn);
        c.Parameters.AddWithValue("p", resourceId);
        if (await c.ExecuteScalarAsync() is not null) { promoter = resourceId; isPromoter = true; }
    }
    if (owner is null && !isPromoter)
        return Results.Json(new { code = "not_found", message = "unknown resource", traceId }, statusCode: 404);

    var allowed = account!.Role == "admin"
        || (isAccount && owner == account.AccountId)
        || (!isAccount && !isPromoter && (owner == account.AccountId || (account.Role == "promoter" && account.PromoterId == promoter)))
        || (isPromoter && account.Role == "promoter" && account.PromoterId == promoter);
    if (!allowed)
    {
        await WriteAudit(conn, resourceId, account.AccountId, "audit.read", "forbidden", traceId);
        return Results.Json(new { code = "forbidden", message = "not allowed to read this audit trail", traceId }, statusCode: 403);
    }
    await WriteAudit(conn, resourceId, account.AccountId, "audit.read", "allowed", traceId);

    await using var cmd = new NpgsqlCommand(
        "SELECT at, actor_id, action, outcome FROM audit_log WHERE resource_id = @r ORDER BY at, id", conn);
    cmd.Parameters.AddWithValue("r", resourceId);
    var rows = new List<object>();
    await using var rowsReader = await cmd.ExecuteReaderAsync();
    while (await rowsReader.ReadAsync())
        rows.Add(new { at = rowsReader.GetDateTime(0), actorId = rowsReader.GetString(1), action = rowsReader.GetString(2), outcome = rowsReader.GetString(3) });
    return Results.Json(rows);
});

await EnsureSchema();
app.Run();
