using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Payments;

public sealed record AccountRow(string AccountId, string Role, string? PromoterId, bool Disabled, int TokenVersion);

public sealed record AccessClaims(string Subject, string Role, string? PromoterId, int TokenVersion, string Jti, long Exp);

public sealed record TokenPair(string AccessToken, string TokenType, int ExpiresIn, string RefreshToken, string RefreshExpiresAt);

/// <summary>
/// Minimal HS256 JWT for payments (ADR-0008 control 1): short-lived access
/// tokens (15 minutes) scoped to this service as audience, plus opaque
/// rotating refresh tokens that live hashed in Postgres. No external JWT
/// package so the verification rules stay visible in the repo.
/// </summary>
public static class Jwt
{
    public const string Issuer = "ticketing-payments";
    public const string Audience = "payments";
    public const string Service = "payments";
    public const int AccessTtlSeconds = 900; // ADR-0008 control 1: <= 15 minutes

    public static string Base64UrlEncode(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public static byte[] Base64UrlDecode(string value)
    {
        var s = value.Replace('-', '+').Replace('_', '/');
        switch (s.Length % 4)
        {
            case 2: s += "=="; break;
            case 3: s += "="; break;
            case 1: throw new FormatException("invalid base64url length");
        }
        return Convert.FromBase64String(s);
    }

    public static string Sign(string secret, string signingInput) =>
        Base64UrlEncode(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes(signingInput)));

    public static string IssueAccessToken(string secret, AccountRow account, DateTimeOffset now, string? jti = null)
    {
        var header = Base64UrlEncode(Encoding.UTF8.GetBytes("{\"alg\":\"HS256\",\"typ\":\"JWT\"}"));
        var payloadJson = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["iss"] = Issuer,
            ["aud"] = Audience,
            ["svc"] = Service,
            ["sub"] = account.AccountId,
            ["role"] = account.Role,
            ["promoter_id"] = account.PromoterId,
            ["ver"] = account.TokenVersion,
            ["iat"] = now.ToUnixTimeSeconds(),
            ["exp"] = now.ToUnixTimeSeconds() + AccessTtlSeconds,
            ["jti"] = jti ?? Guid.NewGuid().ToString(),
        });
        var payload = Base64UrlEncode(Encoding.UTF8.GetBytes(payloadJson));
        var signingInput = header + "." + payload;
        return signingInput + "." + Sign(secret, signingInput);
    }

    public static bool TryVerifyAccessToken(string secret, string token, DateTimeOffset now, out AccessClaims claims)
    {
        claims = default!;
        if (string.IsNullOrEmpty(secret)) return false;
        var parts = token.Split('.');
        if (parts.Length != 3) return false;
        try
        {
            using var headerDoc = JsonDocument.Parse(Base64UrlDecode(parts[0]));
            if (!headerDoc.RootElement.TryGetProperty("alg", out var alg) || alg.GetString() != "HS256") return false;

            var expected = Encoding.ASCII.GetBytes(Sign(secret, parts[0] + "." + parts[1]));
            var actual = Encoding.ASCII.GetBytes(parts[2]);
            if (expected.Length != actual.Length || !CryptographicOperations.FixedTimeEquals(expected, actual)) return false;

            using var doc = JsonDocument.Parse(Base64UrlDecode(parts[1]));
            var root = doc.RootElement;
            if (Str(root, "iss") != Issuer || Str(root, "aud") != Audience || Str(root, "svc") != Service) return false;
            var sub = Str(root, "sub");
            var role = Str(root, "role");
            if (string.IsNullOrEmpty(sub) || string.IsNullOrEmpty(role)) return false;
            if (!root.TryGetProperty("exp", out var expEl) || !expEl.TryGetInt64(out var exp)) return false;
            if (now.ToUnixTimeSeconds() >= exp) return false;
            var iat = root.TryGetProperty("iat", out var iatEl) && iatEl.TryGetInt64(out var i) ? i : 0;
            if (iat > now.ToUnixTimeSeconds() + 60) return false;
            if (!root.TryGetProperty("ver", out var verEl) || !verEl.TryGetInt32(out var ver) || ver < 0) return false;

            var promoter = root.TryGetProperty("promoter_id", out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
            claims = new AccessClaims(sub, role, promoter, ver, Str(root, "jti") ?? "", exp);
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static string? Str(JsonElement root, string name) =>
        root.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() : null;

    public static string NewRefreshToken() => Base64UrlEncode(RandomNumberGenerator.GetBytes(32));

    public static string Sha256Hex(string input) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(input))).ToLowerInvariant();
}
