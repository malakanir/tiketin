using System.Diagnostics.Metrics;
using Npgsql;

namespace Payments;

/// <summary>Database-derived operational state, with no account/hold labels.</summary>
public sealed class PaymentDomainMetrics
{
    public const string MeterName = "Ticketing.Payments.Domain";
    public PaymentDomainMetrics(string connectionString, IMeterFactory meterFactory)
    {
        var meter = meterFactory.Create(MeterName);
        meter.CreateObservableGauge<long>("ticketing.payments.outbox.pending",
            () => Count(connectionString, "SELECT count(*) FROM outbox_event WHERE NOT published"),
            unit: "{event}", description: "Events awaiting JetStream acknowledgement.");
        meter.CreateObservableGauge<long>("ticketing.payments.saga.pending",
            () => Count(connectionString, "SELECT count(*) FROM inventory_saga_operations WHERE completed_at IS NULL"),
            unit: "{operation}", description: "Committed charges awaiting confirm or release.");
        meter.CreateObservableCounter<long>("ticketing.payments.charges",
            () => Count(connectionString, "SELECT count(*) FROM charges"),
            unit: "{charge}", description: "Authoritative committed charges since schema initialization.");
    }
    private static IEnumerable<Measurement<long>> Count(string connectionString, string sql)
    {
        try
        {
            using var connection = new NpgsqlConnection(connectionString);
            connection.Open();
            using var command = new NpgsqlCommand(sql, connection) { CommandTimeout = 2 };
            return new[] { new Measurement<long>(Convert.ToInt64(command.ExecuteScalar())) };
        }
        catch
        {
            // Failed reads are absent rather than falsely reporting zero.
            return Array.Empty<Measurement<long>>();
        }
    }
}
