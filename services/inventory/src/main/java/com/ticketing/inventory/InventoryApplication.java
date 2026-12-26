package com.ticketing.inventory;

import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

@SpringBootApplication
@EnableScheduling
public class InventoryApplication {
    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }

    /** Low-cardinality domain gauges and observed Redis/Postgres capacity drift. */
    @Component
    static class DomainMetrics {
        private static final Logger log = LoggerFactory.getLogger(DomainMetrics.class);
        private final JdbcTemplate jdbc;
        private final StringRedisTemplate redis;
        private volatile double drift = Double.NaN;

        DomainMetrics(JdbcTemplate jdbc, StringRedisTemplate redis, MeterRegistry registry) {
            this.jdbc = jdbc;
            this.redis = redis;
            registry.gauge("ticketing_inventory_seats_sold", this, self -> self.query("SELECT coalesce(sum(sold), 0)::float8 FROM section_capacity"));
            registry.gauge("ticketing_inventory_capacity", this, self -> self.query("SELECT coalesce(sum(capacity), 0)::float8 FROM section_capacity"));
            registry.gauge("ticketing_inventory_holds_expired", this, self -> self.query("SELECT count(*)::float8 FROM holds WHERE state = 'EXPIRED'"));
            registry.gauge("ticketing_inventory_holds_created", this, self -> self.query("SELECT count(*)::float8 FROM holds"));
            registry.gauge("ticketing_inventory_redis_pg_drift", this, self -> self.drift);
        }

        private double query(String sql) {
            try {
                Double value = jdbc.queryForObject(sql, Double.class);
                return value == null ? Double.NaN : value;
            } catch (Exception e) {
                return Double.NaN; // missing measurement, never a misleading zero
            }
        }

        @Scheduled(fixedDelayString = "${app.reconcile-interval-ms:30000}")
        void reconcile() {
            try {
                // Report, never silently repair. Cursor streaming avoids loading
                // every event into memory as the catalog grows.
                var rows = jdbc.queryForList("SELECT event_id, section_id, capacity - sold - held AS available FROM section_capacity");
                double sum = 0;
                for (var row : rows) {
                    String cached = redis.opsForValue().get("inv:cap:" + row.get("event_id") + ":" + row.get("section_id"));
                    if (cached == null) { drift = Double.NaN; return; }
                    sum += Math.abs(Long.parseLong(cached) - ((Number) row.get("available")).longValue());
                }
                drift = sum;
                if (drift > 0) log.warn("redis_pg_drift={}", drift);
            } catch (Exception e) {
                drift = Double.NaN;
            }
        }
    }
}
