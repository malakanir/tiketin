package com.ticketing.inventory;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class InventoryDomainMetricsTest {
    private final MeterRegistry registry = new SimpleMeterRegistry();
    private final InventoryDomainMetrics metrics = new InventoryDomainMetrics(registry);

    @AfterEach
    void clearTransactionSynchronization() {
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.clearSynchronization();
        }
    }

    @Test
    void incrementsHoldCountersOnlyAfterCommit() {
        TransactionSynchronizationManager.initSynchronization();
        metrics.recordHoldCreated();
        metrics.recordHoldsExpired(2);
        assertEquals(0, registry.get("holds_created_total").counter().count());
        assertEquals(0, registry.get("holds_expired_total").counter().count());

        List<TransactionSynchronization> committed = TransactionSynchronizationManager.getSynchronizations();
        TransactionSynchronizationManager.clearSynchronization();
        committed.forEach(TransactionSynchronization::afterCommit);
        assertEquals(1, registry.get("holds_created_total").counter().count());
        assertEquals(2, registry.get("holds_expired_total").counter().count());

        TransactionSynchronizationManager.initSynchronization();
        metrics.recordHoldCreated();
        TransactionSynchronizationManager.clearSynchronization(); // rollback: no afterCommit
        assertEquals(1, registry.get("holds_created_total").counter().count());

        metrics.recordHoldsExpired(0);
        assertEquals(2, registry.get("holds_expired_total").counter().count());
    }

    @Test
    void auditsCapacityAndNonZeroDriftWithoutBusinessIdentifierTags() {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        @SuppressWarnings("unchecked")
        ValueOperations<String, String> values = mock(ValueOperations.class);
        var sections = List.of(
                new InventoryDomainMetrics.CapacitySnapshot("evt-secret", "general", 100, 60, 20),
                new InventoryDomainMetrics.CapacitySnapshot("evt-secret", "empty", 10, 10, 0));
        when(jdbc.query(anyString(), org.mockito.ArgumentMatchers.<RowMapper<InventoryDomainMetrics.CapacitySnapshot>>any()))
                .thenReturn(sections);
        when(redis.opsForValue()).thenReturn(values);
        when(values.get("inv:cap:evt-secret:general")).thenReturn("21");
        when(values.get("inv:cap:evt-secret:empty")).thenReturn(null);

        metrics.auditCapacity(jdbc, redis);

        assertEquals(110, registry.get("capacity_total").gauge().value());
        assertEquals(70, registry.get("seats_sold_total").gauge().value());
        assertEquals(2, registry.get("redis_pg_drift").gauge().value());
        for (var meter : registry.getMeters()) {
            assertTrue(meter.getId().getTags().isEmpty(), "domain metric has identifying labels: " + meter.getId());
        }
    }

    @Test
    void reportsZeroDriftWhenRedisMatchesPostgres() {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        @SuppressWarnings("unchecked")
        ValueOperations<String, String> values = mock(ValueOperations.class);
        when(jdbc.query(anyString(), org.mockito.ArgumentMatchers.<RowMapper<InventoryDomainMetrics.CapacitySnapshot>>any()))
                .thenReturn(List.of(new InventoryDomainMetrics.CapacitySnapshot("event", "floor", 50, 20, 5)));
        when(redis.opsForValue()).thenReturn(values);
        when(values.get("inv:cap:event:floor")).thenReturn("25");

        metrics.auditCapacity(jdbc, redis);

        assertEquals(0, registry.get("redis_pg_drift").gauge().value());
        assertEquals(20, registry.get("seats_sold_total").gauge().value());
        assertEquals(50, registry.get("capacity_total").gauge().value());
    }
}
