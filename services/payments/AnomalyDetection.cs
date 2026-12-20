using System.Text.Json;
using Npgsql;

namespace Payments;

/// <summary>ADR-0008 control 5: durable anomaly observations and alert rules.</summary>
public static class AnomalyDetection
{
    public const string UnpublishedRead = "unpublished_read";
    public const string StaffLocation = "staff_location";
    private static readonly TimeSpan Window = TimeSpan.FromMinutes(10);

    public static async Task Record(
        NpgsqlConnection conn,
        string accountId,
        string kind,
        string? resourceId,
        string? countryCode,
        DateTimeOffset observedAt,
        int burstMinimum,
        int impossibleTravelSeconds)
    {
        await using var tx = await conn.BeginTransactionAsync();
        await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended(@k, 0))", conn, tx))
        {
            gate.Parameters.AddWithValue("k", "security-event:" + accountId);
            await gate.ExecuteNonQueryAsync();
        }

        long eventId;
        await using (var insert = new NpgsqlCommand(@"
INSERT INTO security_events (account_id, kind, resource_id, country_code, occurred_at)
VALUES (@a, @k, @r, @c, @o) RETURNING id", conn, tx))
        {
            insert.Parameters.AddWithValue("a", accountId);
            insert.Parameters.AddWithValue("k", kind);
            insert.Parameters.AddWithValue("r", (object?)resourceId ?? DBNull.Value);
            insert.Parameters.AddWithValue("c", (object?)countryCode ?? DBNull.Value);
            insert.Parameters.AddWithValue("o", observedAt);
            eventId = (long)(await insert.ExecuteScalarAsync())!;
        }

        var windowStart = DateTimeOffset.FromUnixTimeSeconds(observedAt.ToUnixTimeSeconds() / 600 * 600);
        if (kind == UnpublishedRead)
        {
            long currentCount;
            await using (var count = new NpgsqlCommand(@"
SELECT COUNT(DISTINCT resource_id) FROM security_events
WHERE account_id = @a AND kind = 'unpublished_read'
  AND occurred_at > @start AND occurred_at <= @observed", conn, tx))
            {
                count.Parameters.AddWithValue("a", accountId);
                count.Parameters.AddWithValue("start", observedAt - Window);
                count.Parameters.AddWithValue("observed", observedAt);
                currentCount = (long)(await count.ExecuteScalarAsync())!;
            }

            // Persist the greatest preceding sliding-window count. The advisory
            // lock above makes read/compare/update atomic for concurrent bursts.
            long previousMaximum;
            await using (var baseline = new NpgsqlCommand(@"
INSERT INTO security_rule_baselines (account_id, rule, maximum)
VALUES (@a, 'unpublished_resource_burst', 0)
ON CONFLICT (account_id, rule) DO NOTHING;
SELECT maximum FROM security_rule_baselines
WHERE account_id = @a AND rule = 'unpublished_resource_burst'", conn, tx))
            {
                baseline.Parameters.AddWithValue("a", accountId);
                previousMaximum = (long)(await baseline.ExecuteScalarAsync())!;
            }

            if (currentCount > previousMaximum)
            {
                if (currentCount >= burstMinimum)
                {
                    await WriteAlert(conn, tx, accountId, "unpublished_resource_burst", windowStart, JsonSerializer.Serialize(new
                    {
                        resourceCount = currentCount,
                        previousMaximum,
                        minimumThreshold = burstMinimum,
                        windowSeconds = 600,
                    }));
                }
                await using var update = new NpgsqlCommand(@"
UPDATE security_rule_baselines SET maximum = @m, updated_at = now()
WHERE account_id = @a AND rule = 'unpublished_resource_burst'", conn, tx);
                update.Parameters.AddWithValue("a", accountId);
                update.Parameters.AddWithValue("m", currentCount);
                await update.ExecuteNonQueryAsync();
            }
        }
        else if (kind == StaffLocation && countryCode is not null)
        {
            string? previousCountry = null;
            DateTimeOffset previousAt = default;
            await using (var previous = new NpgsqlCommand(@"
SELECT country_code, occurred_at FROM security_events
WHERE account_id = @a AND kind = 'staff_location' AND id < @id
ORDER BY id DESC LIMIT 1", conn, tx))
            {
                previous.Parameters.AddWithValue("a", accountId);
                previous.Parameters.AddWithValue("id", eventId);
                await using var reader = await previous.ExecuteReaderAsync();
                if (await reader.ReadAsync())
                {
                    previousCountry = reader.GetString(0);
                    previousAt = reader.GetFieldValue<DateTimeOffset>(1);
                }
            }

            var elapsed = (observedAt - previousAt).TotalSeconds;
            if (previousCountry is not null && previousCountry != countryCode && elapsed >= 0 && elapsed < impossibleTravelSeconds)
            {
                await WriteAlert(conn, tx, accountId, "impossible_travel", windowStart, JsonSerializer.Serialize(new
                {
                    previousCountry,
                    currentCountry = countryCode,
                    elapsedSeconds = (long)elapsed,
                    thresholdSeconds = impossibleTravelSeconds,
                }));
            }
        }
        await tx.CommitAsync();
    }

    private static async Task WriteAlert(
        NpgsqlConnection conn,
        NpgsqlTransaction tx,
        string accountId,
        string rule,
        DateTimeOffset windowStart,
        string details)
    {
        await using var insert = new NpgsqlCommand(@"
INSERT INTO security_alerts (alert_id, account_id, rule, details, window_start)
VALUES (@id, @a, @r, @d::jsonb, @w)
ON CONFLICT (account_id, rule, window_start) DO NOTHING", conn, tx);
        insert.Parameters.AddWithValue("id", Guid.NewGuid());
        insert.Parameters.AddWithValue("a", accountId);
        insert.Parameters.AddWithValue("r", rule);
        insert.Parameters.AddWithValue("d", details);
        insert.Parameters.AddWithValue("w", windowStart);
        await insert.ExecuteNonQueryAsync();
    }
}
