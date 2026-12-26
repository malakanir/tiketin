using System.Globalization;
using System.Security.Claims;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;

namespace Payments;

/// <summary>External OIDC identity configuration (ADR-0012).</summary>
public sealed class OidcSettings
{
    public const string Scheme = "external-oidc";
    private readonly HashSet<string> mfaMethods;
    private readonly HashSet<string> mfaAcrValues;

    private OidcSettings(IConfiguration config)
    {
        var mode = (config["PAYMENTS_IDENTITY_MODE"] ?? "development").Trim().ToLowerInvariant();
        Issuer = config["Oidc:Issuer"]?.Trim() ?? "";
        Audience = config["Oidc:Audience"]?.Trim() ?? "";
        Authority = config["Oidc:Authority"]?.Trim() ?? Issuer;
        MetadataAddress = config["Oidc:MetadataAddress"]?.Trim()
            ?? (Authority.TrimEnd('/') + "/.well-known/openid-configuration");
        SigningKeysJson = config["Oidc:SigningKeysJson"] ?? "";
        TestFixture = config["Oidc:TestFixture"] == "1";

        switch (mode)
        {
            case "development":
                mfaMethods = new HashSet<string>(StringComparer.Ordinal);
                mfaAcrValues = new HashSet<string>(StringComparer.Ordinal);
                return;
            case "oidc":
                break;
            default:
                throw new InvalidOperationException("PAYMENTS_IDENTITY_MODE must be development or oidc");
        }
        if (!Uri.TryCreate(Issuer, UriKind.Absolute, out _) || string.IsNullOrWhiteSpace(Audience) || string.IsNullOrWhiteSpace(Authority))
            throw new InvalidOperationException("OIDC requires an absolute Oidc:Issuer, Oidc:Audience and Oidc:Authority");

        // Static signing keys are solely for the isolated cryptographic fixture.
        // Production always obtains and refreshes them from HTTPS discovery/JWKS.
        if (!TestFixture && (!RequireHttps(Issuer) || !RequireHttps(MetadataAddress) || !string.IsNullOrEmpty(SigningKeysJson)))
            throw new InvalidOperationException("OIDC production requires HTTPS issuer/discovery and no static signing keys");
        if (TestFixture && string.IsNullOrEmpty(SigningKeysJson))
            throw new InvalidOperationException("The local OIDC fixture requires its generated public signing keys");
        if (SigningKeysJson.Length > 128 * 1024)
            throw new InvalidOperationException("OIDC signing-key fixture is too large");

        mfaMethods = Set(config["Oidc:MfaMethods"] ?? "mfa,otp,totp,webauthn");
        mfaAcrValues = Set(config["Oidc:MfaAcrValues"] ?? "");
        Enabled = true;
    }

    public bool Enabled { get; }
    public string Issuer { get; } = "";
    public string Audience { get; } = "";
    public string IssuerAndAudience => $"{Issuer} / {Audience}";
    public string Authority { get; } = "";
    public string MetadataAddress { get; } = "";
    public string SigningKeysJson { get; } = "";
    public bool TestFixture { get; }

    public static OidcSettings Load(IConfiguration config) => new(config);

    public OpenIdConnectConfiguration? FixtureConfiguration()
    {
        if (!TestFixture) return null;
        var keys = new JsonWebKeySet(SigningKeysJson).GetSigningKeys();
        if (keys.Count == 0) throw new InvalidOperationException("OIDC fixture has no signing keys");
        var configuration = new OpenIdConnectConfiguration { Issuer = Issuer };
        foreach (var key in keys) configuration.SigningKeys.Add(key);
        return configuration;
    }

    public static TokenValidationParameters TokenValidation(OidcSettings settings) => new()
    {
        ValidateIssuer = true,
        ValidIssuer = settings.Issuer,
        ValidateAudience = true,
        ValidAudience = settings.Audience,
        ValidateIssuerSigningKey = true,
        RequireSignedTokens = true,
        ValidateLifetime = true,
        RequireExpirationTime = true,
        ClockSkew = TimeSpan.FromSeconds(30),
        NameClaimType = "sub",
        RoleClaimType = "role",
    };

    /// <summary>Checks account binding, bounded lifetime and operator step-up.</summary>
    public string? ValidateIdentity(AccountRow account, ClaimsPrincipal principal)
    {
        if (account.Disabled) return "account_disabled";
        if (principal.FindFirstValue("sub") != account.AccountId
            || principal.Claims.Where(c => c.Type == "role").Select(c => c.Value).ToArray()
                is not [string role]
            || !string.Equals(role, account.Role, StringComparison.Ordinal))
            return "invalid_identity_binding";
        if (account.Role == "promoter"
            && !string.Equals(principal.FindFirstValue("promoter_id"), account.PromoterId, StringComparison.Ordinal))
            return "invalid_identity_binding";

        // JWT expiry alone does not establish the original session's length.
        if (!long.TryParse(principal.FindFirstValue("iat"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var issuedAt)
            || !long.TryParse(principal.FindFirstValue("exp"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var expiresAt)
            || expiresAt <= issuedAt || expiresAt - issuedAt > 15 * 60)
            return "invalid_identity_lifetime";

        if (account.Role is "admin" or "promoter" && !HasMfa(principal)) return "mfa_required";
        return null;
    }

    public bool HasMfa(ClaimsPrincipal principal) =>
        principal.Claims.Any(c => c.Type == "amr" && mfaMethods.Contains(c.Value))
        || mfaAcrValues.Contains(principal.FindFirstValue("acr") ?? "");

    private static bool RequireHttps(string value) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps;

    private static HashSet<string> Set(string? values) => new(
        (values ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries),
        StringComparer.Ordinal);
}
