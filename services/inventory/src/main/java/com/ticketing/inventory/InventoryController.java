package com.ticketing.inventory;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.opentelemetry.api.trace.Span;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.bind.annotation.*;

import java.sql.Timestamp;
import java.time.Instant;
import java.util.*;

@RestController
public class InventoryController {
    private static final DefaultRedisScript<Long> RESERVE = new DefaultRedisScript<>(
            "local cap = redis.call('GET', KEYS[1]) " +
            "if not cap then return -2 end " +
            "if tonumber(cap) < tonumber(ARGV[1]) then return 0 end " +
            "redis.call('DECRBY', KEYS[1], ARGV[1]) " +
            "redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3]) " +
            "return 1", Long.class);

    private final JdbcTemplate jdbc;
    private final StringRedisTemplate redis;
    private final TransactionTemplate tx;
    private final InventoryDomainMetrics domainMetrics;
    private final ObjectMapper json;
    private final String admissionSecret;
    private final String chargeKey;
    private final int holdTtlSeconds;

    public InventoryController(
            JdbcTemplate jdbc,
            StringRedisTemplate redis,
            TransactionTemplate tx,
            InventoryDomainMetrics domainMetrics,
            ObjectMapper json,
            @Value("${app.admission-secret}") String admissionSecret,
            @Value("${app.charge-key}") String chargeKey,
            @Value("${app.hold-ttl-seconds}") int holdTtlSeconds) {
        this.jdbc = jdbc;
        this.redis = redis;
        this.tx = tx;
        this.domainMetrics = domainMetrics;
        this.json = json;
        this.admissionSecret = admissionSecret;
        this.chargeKey = chargeKey;
        this.holdTtlSeconds = holdTtlSeconds;
    }

    @GetMapping("/health/live")
    public Map<String, Object> live() {
        return Map.of("status", "ok", "service", "inventory");
    }

    @GetMapping("/health/ready")
    public ResponseEntity<Map<String, Object>> ready() {
        try {
            jdbc.queryForObject("SELECT 1", Integer.class);
            redis.getConnectionFactory().getConnection().ping();
            return ResponseEntity.ok(Map.of("status", "ok", "database", "ok", "redis", "ok"));
        } catch (Exception e) {
            return ResponseEntity.status(503).body(Map.of("status", "unavailable"));
        }
    }

    private String capKey(String eventId, String sectionId) {
        return "inv:cap:" + eventId + ":" + sectionId;
    }

    @PostMapping("/admin/seed")
    public ResponseEntity<?> seed(@RequestBody JsonNode body, @RequestAttribute(value = "traceId", required = false) String traceId) {
        String eventId = body.path("eventId").asText("");
        if (eventId.isEmpty()) return error(400, "bad_request", "eventId is required", traceId);
        tx.executeWithoutResult(status -> {
            jdbc.update("DELETE FROM seat_allocation WHERE event_id = ?", eventId);
            jdbc.update("DELETE FROM holds WHERE event_id = ?", eventId);
            jdbc.update("DELETE FROM section_capacity WHERE event_id = ?", eventId);
            for (JsonNode section : body.path("sections")) {
                String sectionId = section.path("sectionId").asText("");
                int capacity = section.path("capacity").asInt(-1);
                long price = section.path("priceMinor").asLong(250_000);
                if (sectionId.isEmpty() || capacity < 0) continue;
                jdbc.update("INSERT INTO section_capacity (event_id, section_id, capacity, sold, held, price_minor) VALUES (?, ?, ?, 0, 0, ?)",
                        eventId, sectionId, capacity, price);
                redis.opsForValue().set(capKey(eventId, sectionId), String.valueOf(capacity));
            }
            auditCapacityMetricsInCurrentTransaction();
        });
        return ResponseEntity.ok(Map.of("eventId", eventId, "seeded", true));
    }

    @GetMapping("/events/{eventId}/availability")
    public ResponseEntity<?> availability(@PathVariable String eventId,
                                          @RequestAttribute(value = "traceId", required = false) String traceId) {
        Span.current().setAttribute("event_id", eventId);
        List<Map<String, Object>> sections = jdbc.query(
                "SELECT section_id, capacity, sold, held FROM section_capacity WHERE event_id = ? ORDER BY section_id",
                (rs, n) -> {
                    int capacity = rs.getInt("capacity");
                    int sold = rs.getInt("sold");
                    int held = rs.getInt("held");
                    Map<String, Object> row = new LinkedHashMap<>();
                    row.put("sectionId", rs.getString("section_id"));
                    row.put("capacity", capacity);
                    row.put("sold", sold);
                    row.put("held", held);
                    row.put("available", capacity - sold - held);
                    return row;
                }, eventId);
        if (sections.isEmpty()) return error(404, "not_found", "unknown event", traceId);
        return ResponseEntity.ok(Map.of("eventId", eventId, "sections", sections));
    }

    public record HoldRequest(String accountId, String sectionId, int quantity, List<String> seatIds) {}

    @PostMapping("/events/{eventId}/holds")
    public ResponseEntity<?> acquire(@PathVariable String eventId,
                                     @RequestHeader(value = "Idempotency-Key", required = false) String idemKey,
                                     @RequestHeader(value = "X-Admission-Token", required = false) String token,
                                     @RequestBody HoldRequest req,
                                     @RequestAttribute(value = "traceId", required = false) String traceId) {
        if (idemKey == null || idemKey.isBlank()) return error(400, "bad_request", "Idempotency-Key is required", traceId);
        AdmissionToken.Claims claims = AdmissionToken.verify(admissionSecret, token, Instant.now());
        if (claims == null) return error(429, "admission_required", "valid admission token required", traceId);
        if (!claims.eventId().equals(eventId)) return error(429, "admission_required", "token is for another event", traceId);
        if (req.accountId() == null || req.accountId().isBlank() || req.sectionId() == null || req.sectionId().isBlank()
                || req.quantity() < 1 || req.quantity() > 4) {
            return error(400, "bad_request", "accountId, sectionId and quantity 1..4 are required", traceId);
        }
        if (!claims.accountId().equals(req.accountId())) {
            return error(429, "admission_required", "token belongs to another account", traceId);
        }
        Span.current()
                .setAttribute("event_id", eventId)
                .setAttribute("account_id", req.accountId());

        String hash = AdmissionToken.requestHash(eventId, req.accountId(), req.sectionId(),
                String.valueOf(req.quantity()), req.seatIds() == null ? "" : String.join(",", req.seatIds()));

        List<Map<String, Object>> existing = jdbc.query(
                "SELECT hold_id, state, expires_at, request_hash FROM holds WHERE idempotency_key = ?",
                (rs, n) -> Map.of("holdId", rs.getObject("hold_id").toString(), "state", rs.getString("state"),
                        "expiresAt", rs.getTimestamp("expires_at").toInstant().toString(),
                        "requestHash", rs.getString("request_hash")), idemKey);
        if (!existing.isEmpty()) {
            Map<String, Object> row = existing.get(0);
            if (!hash.equals(row.get("requestHash"))) return error(409, "idempotency_conflict", "same key with different payload", traceId);
            return holdResponse(row);
        }

        Integer capacity = jdbc.query("SELECT capacity FROM section_capacity WHERE event_id = ? AND section_id = ?",
                rs -> rs.next() ? rs.getInt(1) : null, eventId, req.sectionId());
        if (capacity == null) return error(404, "not_found", "unknown event or section", traceId);

        UUID holdId = Uuid7.next();
        Span.current().setAttribute("hold_id", holdId.toString());
        Instant expiresAt = Instant.now().plusSeconds(holdTtlSeconds);

        Long redisResult;
        try {
            redisResult = redis.execute(RESERVE,
                    List.of(capKey(eventId, req.sectionId()), "inv:hold:" + holdId),
                    String.valueOf(req.quantity()), holdId.toString(), String.valueOf(holdTtlSeconds));
        } catch (Exception e) {
            return error(503, "cache_unavailable", "inventory cache unavailable", traceId);
        }
        if (redisResult == null || redisResult < 0) {
            return error(503, "cache_unavailable", "inventory cache unavailable", traceId);
        }
        if (redisResult == 0) return error(409, "sold_out", "not enough capacity", traceId);

        try {
            return tx.execute(status -> {
                jdbc.update("INSERT INTO holds (hold_id, event_id, section_id, account_id, quantity, state, expires_at, idempotency_key, request_hash, trace_id) VALUES (?, ?, ?, ?, ?, 'HELD', ?, ?, ?, ?)",
                        holdId, eventId, req.sectionId(), req.accountId(), req.quantity(), Timestamp.from(expiresAt), idemKey, hash, traceId);
                for (int i = 0; i < req.quantity(); i++) {
                    String seatId = "ga-" + Uuid7.next();
                    jdbc.update("INSERT INTO seat_allocation (hold_id, event_id, section_id, seat_id, state, account_id, expires_at) VALUES (?, ?, ?, ?, 'HELD', ?, ?)",
                            holdId, eventId, req.sectionId(), seatId, req.accountId(), Timestamp.from(expiresAt));
                }
                int updated = jdbc.update("UPDATE section_capacity SET held = held + ? WHERE event_id = ? AND section_id = ? AND sold + held + ? <= capacity",
                        req.quantity(), eventId, req.sectionId(), req.quantity());
                if (updated == 0) throw new CapacityGone();
                outbox("inventory.hold.created", traceId, Map.of(
                        "hold_id", holdId.toString(), "event_id", eventId, "section_id", req.sectionId(),
                        "quantity", req.quantity(), "expires_at", expiresAt.toString()));
                domainMetrics.recordHoldCreated();
                auditCapacityMetricsInCurrentTransaction();
                Map<String, Object> hold = new LinkedHashMap<>();
                hold.put("holdId", holdId.toString());
                hold.put("state", "HELD");
                hold.put("eventId", eventId);
                hold.put("sectionId", req.sectionId());
                hold.put("quantity", req.quantity());
                hold.put("expiresAt", expiresAt.toString());
                hold.put("serverTime", Instant.now().toString());
                return ResponseEntity.status(201).body(hold);
            });
        } catch (CapacityGone e) {
            compensateRedis(eventId, req.sectionId(), holdId, req.quantity());
            return error(409, "sold_out", "not enough capacity", traceId);
        } catch (Exception e) {
            compensateRedis(eventId, req.sectionId(), holdId, req.quantity());
            List<Map<String, Object>> raced = jdbc.query(
                    "SELECT hold_id, state, expires_at, request_hash FROM holds WHERE idempotency_key = ?",
                    (rs, n) -> Map.of("holdId", rs.getObject("hold_id").toString(), "state", rs.getString("state"),
                            "expiresAt", rs.getTimestamp("expires_at").toInstant().toString(),
                            "requestHash", rs.getString("request_hash")), idemKey);
            if (!raced.isEmpty() && hash.equals(raced.get(0).get("requestHash"))) return holdResponse(raced.get(0));
            return error(500, "internal_error", "could not persist hold", traceId);
        }
    }

    private ResponseEntity<?> holdResponse(Map<String, Object> row) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("holdId", row.get("holdId"));
        body.put("state", row.get("state"));
        body.put("expiresAt", row.get("expiresAt"));
        Object expires = row.get("expiresAt");
        if (expires instanceof Instant instant) body.put("expiresAt", instant.toString());
        body.put("serverTime", Instant.now().toString());
        return ResponseEntity.status(201).body(body);
    }

    private void compensateRedis(String eventId, String sectionId, UUID holdId, int quantity) {
        try {
            redis.opsForValue().increment(capKey(eventId, sectionId), quantity);
            redis.delete("inv:hold:" + holdId);
        } catch (Exception ignored) {
        }
    }

    // Only payments may resolve this context. It is routed as /inventory/internal/*
    // by edge only to return 404; public hold ownership is never exposed there.
    @GetMapping("/internal/holds/{holdId}/payment-context")
    public ResponseEntity<?> paymentContext(@PathVariable UUID holdId,
                                            @RequestHeader(value = "X-Inventory-Charge-Key", required = false) String suppliedKey,
                                            @RequestAttribute(value = "traceId", required = false) String traceId) {
        if (!ChargeAuthorization.keyMatches(chargeKey, suppliedKey)) {
            return error(401, "unauthorized", "valid inventory service credential required", traceId);
        }
        List<Map<String, Object>> rows = jdbc.query(
                "SELECT h.account_id, h.quantity, h.state, h.expires_at, c.price_minor FROM holds h " +
                        "JOIN section_capacity c ON c.event_id = h.event_id AND c.section_id = h.section_id WHERE h.hold_id = ?",
                (rs, n) -> Map.of("accountId", rs.getString("account_id"), "quantity", rs.getInt("quantity"),
                        "priceMinor", rs.getLong("price_minor"), "state", rs.getString("state"),
                        "expiresAt", rs.getTimestamp("expires_at").toInstant()), holdId);
        if (rows.isEmpty()) return error(404, "not_found", "unknown hold", traceId);
        Map<String, Object> hold = rows.get(0);
        String state = (String) hold.get("state");
        if (state.equals("HELD") && ((Instant) hold.get("expiresAt")).isBefore(Instant.now())) {
            return error(410, "hold_expired", "hold has expired", traceId);
        }
        // SOLD is allowed so an idempotent replay can complete its existing
        // charge lookup. A second charge is stopped by payments' hold lock.
        if (!state.equals("HELD") && !state.equals("SOLD")) {
            return error(409, "invalid_hold_state", "hold is not available for payment", traceId);
        }
        return ResponseEntity.ok(Map.of("accountId", hold.get("accountId"), "quantity", hold.get("quantity"),
                "priceMinor", hold.get("priceMinor")));
    }
    @PostMapping("/holds/{holdId}/confirm")
    public ResponseEntity<?> confirm(@PathVariable UUID holdId,
                                     @RequestHeader(value = "Idempotency-Key", required = false) String idemKey,
                                     @RequestAttribute(value = "traceId", required = false) String traceId) {
        if (idemKey == null || idemKey.isBlank()) return error(400, "bad_request", "Idempotency-Key is required", traceId);
        Span.current().setAttribute("hold_id", holdId.toString());
        return tx.execute(status -> {
            List<Map<String, Object>> rows = jdbc.query(
                    "SELECT hold_id, event_id, section_id, account_id, quantity, state, expires_at FROM holds WHERE hold_id = ? FOR UPDATE",
                    (rs, n) -> {
                        Map<String, Object> m = new LinkedHashMap<>();
                        m.put("holdId", rs.getObject("hold_id").toString());
                        m.put("eventId", rs.getString("event_id"));
                        m.put("sectionId", rs.getString("section_id"));
                        m.put("accountId", rs.getString("account_id"));
                        m.put("quantity", rs.getInt("quantity"));
                        m.put("state", rs.getString("state"));
                        m.put("expiresAt", rs.getTimestamp("expires_at").toInstant());
                        return m;
                    }, holdId);
            if (rows.isEmpty()) return error(404, "not_found", "unknown hold", traceId);
            Map<String, Object> hold = rows.get(0);
            String state = (String) hold.get("state");
            int quantity = (int) hold.get("quantity");
            String eventId = (String) hold.get("eventId");
            String sectionId = (String) hold.get("sectionId");
            if (state.equals("SOLD")) return holdDetail(hold);
            if (state.equals("EXPIRED") || (state.equals("HELD") && ((Instant) hold.get("expiresAt")).isBefore(Instant.now()))) {
                return error(410, "hold_expired", "hold has expired", traceId);
            }
            if (!state.equals("HELD")) return error(409, "invalid_state", "hold is " + state, traceId);
            jdbc.update("UPDATE holds SET state = 'SOLD' WHERE hold_id = ?", holdId);
            jdbc.update("UPDATE seat_allocation SET state = 'SOLD' WHERE hold_id = ?", holdId);
            jdbc.update("UPDATE section_capacity SET held = held - ?, sold = sold + ? WHERE event_id = ? AND section_id = ?",
                    quantity, quantity, eventId, sectionId);
            outbox("inventory.seat.sold", traceId, Map.of("hold_id", holdId.toString(), "event_id", eventId,
                    "section_id", sectionId, "quantity", quantity, "account_id", hold.get("accountId")));
            auditCapacityMetricsInCurrentTransaction();
            hold.put("state", "SOLD");
            return holdDetail(hold);
        });
    }

    private ResponseEntity<?> holdDetail(Map<String, Object> hold) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("holdId", hold.get("holdId"));
        body.put("state", hold.get("state"));
        body.put("eventId", hold.get("eventId"));
        body.put("sectionId", hold.get("sectionId"));
        body.put("quantity", hold.get("quantity"));
        body.put("expiresAt", hold.get("expiresAt").toString());
        body.put("serverTime", Instant.now().toString());
        return ResponseEntity.ok(body);
    }

    @PostMapping("/holds/{holdId}/release")
    public ResponseEntity<?> release(@PathVariable UUID holdId,
                                     @RequestHeader(value = "Idempotency-Key", required = false) String idemKey,
                                     @RequestAttribute(value = "traceId", required = false) String traceId) {
        if (idemKey == null || idemKey.isBlank()) return error(400, "bad_request", "Idempotency-Key is required", traceId);
        Span.current().setAttribute("hold_id", holdId.toString());
        String outcome = tx.execute(status -> {
            List<Map<String, Object>> rows = jdbc.query(
                    "SELECT event_id, section_id, quantity, state FROM holds WHERE hold_id = ? FOR UPDATE",
                    (rs, n) -> Map.of("eventId", rs.getString("event_id"), "sectionId", rs.getString("section_id"),
                            "quantity", rs.getInt("quantity"), "state", rs.getString("state")), holdId);
            if (rows.isEmpty()) return "missing";
            Map<String, Object> hold = rows.get(0);
            String state = (String) hold.get("state");
            if (state.equals("SOLD")) return "sold";
            // Already terminal: return without crediting Redis again below.
            if (state.equals("RELEASED") || state.equals("EXPIRED")) return "noop";
            int quantity = (int) hold.get("quantity");
            jdbc.update("UPDATE holds SET state = 'RELEASED' WHERE hold_id = ?", holdId);
            jdbc.update("UPDATE seat_allocation SET state = 'RELEASED' WHERE hold_id = ?", holdId);
            jdbc.update("UPDATE section_capacity SET held = held - ? WHERE event_id = ? AND section_id = ?",
                    quantity, hold.get("eventId"), hold.get("sectionId"));
            outbox("inventory.hold.released", traceId, Map.of("hold_id", holdId.toString(), "reason", "buyer_request"));
            auditCapacityMetricsInCurrentTransaction();
            return "released";
        });
        if ("missing".equals(outcome)) return error(404, "not_found", "unknown hold", traceId);
        if ("sold".equals(outcome)) return error(409, "already_sold", "hold is already sold", traceId);
        if ("noop".equals(outcome)) return ResponseEntity.noContent().build();
        Map<String, Object> hold = jdbc.query("SELECT event_id, section_id, quantity FROM holds WHERE hold_id = ?",
                rs -> rs.next() ? Map.of("eventId", rs.getString(1), "sectionId", rs.getString(2), "quantity", rs.getInt(3)) : Map.of(), holdId);
        if (!hold.isEmpty()) {
            try {
                redis.opsForValue().increment(capKey((String) hold.get("eventId"), (String) hold.get("sectionId")), (Integer) hold.get("quantity"));
                redis.delete("inv:hold:" + holdId);
            } catch (Exception ignored) {
            }
        }
        reconcileCapacityMetrics();
        return ResponseEntity.noContent().build();
    }

    @Scheduled(fixedDelay = 10_000)
    public void expireHolds() {
        try {
            List<Map<String, Object>> expired = tx.execute(status -> {
                List<Map<String, Object>> rows = jdbc.query(
                        "UPDATE holds SET state = 'EXPIRED' WHERE state = 'HELD' AND expires_at < now() " +
                        "RETURNING hold_id, event_id, section_id, quantity",
                        (rs, n) -> Map.of("holdId", rs.getObject("hold_id").toString(), "eventId", rs.getString("event_id"),
                                "sectionId", rs.getString("section_id"), "quantity", rs.getInt("quantity")));
                for (Map<String, Object> row : rows) {
                    jdbc.update("UPDATE seat_allocation SET state = 'EXPIRED' WHERE hold_id = ?", UUID.fromString((String) row.get("holdId")));
                    jdbc.update("UPDATE section_capacity SET held = held - ? WHERE event_id = ? AND section_id = ?",
                            row.get("quantity"), row.get("eventId"), row.get("sectionId"));
                    outbox("inventory.hold.expired", null, Map.of("hold_id", row.get("holdId"), "reason", "ttl"));
                }
                domainMetrics.recordHoldsExpired(rows.size());
                if (!rows.isEmpty()) auditCapacityMetricsInCurrentTransaction();
                return rows;
            });
            if (expired != null) {
                for (Map<String, Object> row : expired) {
                    try {
                        redis.opsForValue().increment(capKey((String) row.get("eventId"), (String) row.get("sectionId")), (Integer) row.get("quantity"));
                        redis.delete("inv:hold:" + row.get("holdId"));
                    } catch (Exception ignored) {
                    }
                }
                if (!expired.isEmpty()) reconcileCapacityMetrics();
            }
        } catch (Exception ignored) {
        }
    }

    private void auditCapacityMetricsInCurrentTransaction() {
        try {
            domainMetrics.auditCapacity(jdbc, redis);
        } catch (RuntimeException ignored) {
            // Observability must not roll back or reject an inventory operation.
        }
    }

    @Scheduled(fixedDelayString = "${app.metrics.capacity-audit-ms:10000}")
    public void reconcileCapacityMetrics() {
        try {
            tx.executeWithoutResult(status -> domainMetrics.auditCapacity(jdbc, redis));
        } catch (Exception ignored) {
            // Capacity gauges retain their last successful snapshot until the next audit.
        }
    }

    private void outbox(String type, String traceId, Map<String, Object> data) {
        try {
            jdbc.update("INSERT INTO outbox_event (id, type, trace_id, data) VALUES (?, ?, ?, ?::jsonb)",
                    Uuid7.next(), type, traceId, json.writeValueAsString(data));
        } catch (Exception e) {
            throw new IllegalStateException("outbox write failed", e);
        }
    }

    private ResponseEntity<Map<String, Object>> error(int status, String code, String message, String traceId) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("code", code);
        body.put("message", message);
        body.put("traceId", traceId);
        return ResponseEntity.status(HttpStatus.valueOf(status)).body(body);
    }

    static class CapacityGone extends RuntimeException {}
}
