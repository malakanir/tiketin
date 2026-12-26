package com.ticketing.inventory;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.util.concurrent.atomic.AtomicLong;

/** Inventory domain metrics without event, account, or hold identifiers. */
@Component
public class InventoryDomainMetrics {
    private final Counter holdsCreated;
    private final Counter holdsExpired;
    private final AtomicLong capacity = new AtomicLong();
    private final AtomicLong seatsSold = new AtomicLong();
    private final AtomicLong redisPgDrift = new AtomicLong();

    public InventoryDomainMetrics(MeterRegistry registry) {
        holdsCreated = Counter.builder("holds_created_total")
                .description("Committed inventory holds created")
                .register(registry);
        holdsExpired = Counter.builder("holds_expired_total")
                .description("Committed inventory holds expired by the TTL sweeper")
                .register(registry);
        Gauge.builder("capacity_total", capacity, AtomicLong::doubleValue)
                .description("Current PostgreSQL inventory capacity across all sections")
                .register(registry);
        Gauge.builder("seats_sold_total", seatsSold, AtomicLong::doubleValue)
                .description("Current PostgreSQL sold inventory across all sections")
                .register(registry);
        Gauge.builder("redis_pg_drift", redisPgDrift, AtomicLong::doubleValue)
                .description("Absolute available-seat drift between Redis and PostgreSQL; missing keys contribute at least one")
                .register(registry);
    }

    void recordHoldCreated() {
        afterCommit(holdsCreated::increment);
    }

    void recordHoldsExpired(int count) {
        if (count > 0) afterCommit(() -> holdsExpired.increment(count));
    }

    /** Call with the controller's TransactionTemplate so all reads share one DB snapshot. */
    void auditCapacity(JdbcTemplate jdbc, StringRedisTemplate redis) {
        var sections = jdbc.query(
                "SELECT event_id, section_id, capacity, sold, held FROM section_capacity",
                (rs, rowNum) -> new CapacitySnapshot(
                        rs.getString("event_id"), rs.getString("section_id"),
                        rs.getLong("capacity"), rs.getLong("sold"), rs.getLong("held")));
        long totalCapacity = 0;
        long totalSold = 0;
        long drift = 0;
        for (CapacitySnapshot section : sections) {
            totalCapacity += section.capacity();
            totalSold += section.sold();
            long expectedAvailable = section.capacity() - section.sold() - section.held();
            String cached = redis.opsForValue().get(capKey(section.eventId(), section.sectionId()));
            long available = parseCapacity(cached);
            if (available < 0) {
                // An absent or malformed cache value can never be considered reconciled.
                drift += Math.max(1, expectedAvailable);
            } else {
                drift += Math.max(expectedAvailable, available) - Math.min(expectedAvailable, available);
            }
        }
        capacity.set(totalCapacity);
        seatsSold.set(totalSold);
        redisPgDrift.set(drift);
    }

    private static String capKey(String eventId, String sectionId) {
        return "inv:cap:" + eventId + ":" + sectionId;
    }

    private static long parseCapacity(String cached) {
        if (cached == null) return -1;
        try {
            return Long.parseLong(cached);
        } catch (NumberFormatException ignored) {
            return -1;
        }
    }

    private static void afterCommit(Runnable increment) {
        if (!TransactionSynchronizationManager.isSynchronizationActive()) {
            increment.run();
            return;
        }
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCommit() {
                increment.run();
            }
        });
    }

    record CapacitySnapshot(String eventId, String sectionId, long capacity, long sold, long held) {}
}
