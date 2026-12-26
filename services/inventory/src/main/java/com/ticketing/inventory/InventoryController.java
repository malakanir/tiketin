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
    static final int HOLD_EXTENSION_SECONDS = 300;

    private static final DefaultRedisScript<Long> RESERVE = new DefaultRedisScript<>(
            "local cap = redis.call('GET', KEYS[1]) " +
            "if not cap then return -2 end " +
            "if tonumber(cap) < tonumber(ARGV[1]) then return 0 end " +
            "redis.call('DECRBY', KEYS[1], ARGV[1]) " +
            "redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3]) " +
            "return 1", Long.class);

    // Match the ledger hold id, refuse to revive an absent/expired key, and
    // extend from the ledger's new absolute deadline in one Redis operation.
    private static final DefaultRedisScript<Long> EXTEND = new DefaultRedisScript<>(
            "local owner = redis.call('GET', KEYS[1]) " +
            "if not owner then return 0 end " +
            "if owner ~= ARGV[1] then return -1 end " +
            "return redis.call('PEXPIRE', KEYS[1], ARGV[2])", Long.class);

    private final JdbcTemplate jdbc;
    private final StringRedisTemplate redis;
    private final TransactionTemplate tx;
    private final ObjectMapper json;
    private final String admissionSecret;
    private final String chargeKey;
    private final int holdTtlSeconds;

    public InventoryController(
            JdbcTemplate jdbc,
            StringRedisTemplate redis,
            TransactionTemplate tx,
            ObjectMapper json,
            @Value("${app.admission-secret}") String admissionSecret,
            @Value("${app.charge-key}") String chargeKey,
            @Value("${app.hold-ttl-seconds}") int holdTtlSeconds) {
        this.jdbc = jdbc;
        this.redis = redis;
        this.tx = tx;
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
            // Clear stored idempotent responses before resetting this
            // development fixture's holds. Audit history is retained.
            jdbc.update("DELETE FROM hold_idempotency WHERE hold_id IN (SELECT hold_id FROM holds WHERE event_id = ?)", eventId);
            jdbc.update("DELETE FROM seat_allocation WHERE event_id = ?", eventId);
            jdbc.update("DELETE FROM holds WHERE event_id = ?", eventId);
            jdbc.update("DELETE FROM section_capacity WHERE event_id = ?", eventId);
            for (JsonNode section : body.path("sections")) {
                String sectionId = section.path("sectionId").asText("");
                int capacity = section.path("capacity").asInt(-1);
                long price = section.path("priceMinor").asLong(250_000);
                if (sectionId.isEmpty() || capacity < 0) continue;
                boolean assigned = section.path("assigned").asBoolean(false);
                jdbc.update("INSERT INTO section_capacity (event_id, section_id, capacity, sold, held, price_minor, assigned) VALUES (?, ?, ?, 0, 0, ?, ?)",
                        eventId, sectionId, capacity, price, assigned);
                redis.opsForValue().set(capKey(eventId, sectionId), String.valueOf(capacity));
            }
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

        String selectedSeats = SeatAllocator.jsonSeats(req.seatIds());
        String legacyHash = AdmissionToken.requestHash(eventId, req.accountId(), req.sectionId(),
                String.valueOf(req.quantity()), selectedSeats);
        String hash = AdmissionToken.requestHash("acquire", eventId, req.accountId(), req.sectionId(),
                String.valueOf(req.quantity()), selectedSeats);
        ResponseEntity<?> replay = replay(idemKey, "acquire", hash, traceId);
        if (replay != null) return replay;

        // Backward-compatible replay for rows created before hold_idempotency.
        List<Map<String, Object>> existing = jdbc.query(
                        "SELECT h.hold_id, h.state, h.expires_at, h.event_id, h.section_id, h.quantity, h.request_hash, " +
                "coalesce((SELECT json_agg(a.seat_id ORDER BY a.id)::text FROM seat_allocation a WHERE a.hold_id = h.hold_id), '[]') AS seat_ids " +
                "FROM holds h WHERE h.idempotency_key = ?",
                this::holdSummary, idemKey);
        if (!existing.isEmpty()) {
            if (!legacyHash.equals(existing.get(0).get("requestHash"))) {
                return error(409, "idempotency_conflict", "same key with different payload", traceId);
            }
            return holdResponse(existing.get(0));
        }

        Section section = jdbc.query("SELECT capacity, assigned FROM section_capacity WHERE event_id = ? AND section_id = ?",
                rs -> rs.next() ? new Section(rs.getInt("capacity"), rs.getBoolean("assigned")) : null, eventId, req.sectionId());
        if (section == null) return rememberDetached(idemKey, "acquire", hash, null,
                error(404, "not_found", "unknown event or section", traceId), traceId);

        try {
            SeatAllocator.validate(section.assigned(), req.quantity(), section.capacity(), req.seatIds());
        } catch (SeatAllocator.InvalidSelection e) {
            return rememberDetached(idemKey, "acquire", hash, null,
                    error(400, "invalid_seat_selection", "assigned sections require unique canonical seats A-1 through A-200", traceId), traceId);
        }

        UUID holdId = Uuid7.next();
        Span.current().setAttribute("hold_id", holdId.toString());
        // PostgreSQL timestamps have microsecond precision. Return the same
        // persisted deadline so extending it cannot round the public expiry.
        Instant expiresAt = Instant.now().truncatedTo(java.time.temporal.ChronoUnit.MICROS).plusSeconds(holdTtlSeconds);

        Long redisResult;
        try {
            redisResult = redis.execute(RESERVE,
                    List.of(capKey(eventId, req.sectionId()), "inv:hold:" + holdId),
                    String.valueOf(req.quantity()), holdId.toString(), String.valueOf(holdTtlSeconds));
        } catch (Exception e) {
            return rememberDetached(idemKey, "acquire", hash, holdId,
                    error(503, "cache_unavailable", "inventory cache unavailable", traceId), traceId);
        }
        if (redisResult == null || redisResult < 0) {
            return rememberDetached(idemKey, "acquire", hash, holdId,
                    error(503, "cache_unavailable", "inventory cache unavailable", traceId), traceId);
        }
        if (redisResult == 0) return rememberDetached(idemKey, "acquire", hash, holdId,
                error(409, "sold_out", "not enough capacity", traceId), traceId);

        try {
            return tx.execute(status -> {
                // The unique idempotency key and live-capacity constraint stay
                // in the same transaction. A racing loser compensates Redis.
                ResponseEntity<?> racedReplay = replay(idemKey, "acquire", hash, traceId);
                if (racedReplay != null) {
                    compensateRedis(eventId, req.sectionId(), holdId, req.quantity());
                    return racedReplay;
                }
                jdbc.update("INSERT INTO holds (hold_id, event_id, section_id, account_id, quantity, state, expires_at, idempotency_key, request_hash, trace_id) VALUES (?, ?, ?, ?, ?, 'HELD', ?, ?, ?, ?)",
                        holdId, eventId, req.sectionId(), req.accountId(), req.quantity(), Timestamp.from(expiresAt), idemKey, hash, traceId);
                if (!section.assigned() && req.seatIds() != null && !req.seatIds().isEmpty()) throw new SeatAllocator.InvalidSelection();
                SeatAllocator.validate(section.assigned(), req.quantity(), section.capacity(), req.seatIds());
                SeatAllocator allocator = SeatAllocator.forHold(jdbc, eventId, req.sectionId(), section.capacity());
                List<String> seatIds = allocator.persist(allocator.selectAssigned(req.quantity(), req.seatIds(), section.assigned()), holdId);

                int updated = jdbc.update("UPDATE section_capacity SET held = held + ? WHERE event_id = ? AND section_id = ? AND sold + held + ? <= capacity",
                        req.quantity(), eventId, req.sectionId(), req.quantity());
                if (updated == 0) throw new CapacityGone();
                audit(holdId, "AVAILABLE", "HELD", "acquired", traceId, Map.of());
                outbox("inventory.hold.created", traceId, Map.of(
                        "hold_id", holdId.toString(), "event_id", eventId, "section_id", req.sectionId(),
                        "quantity", req.quantity(), "seat_ids", seatIds, "expires_at", expiresAt.toString()));
                Map<String, Object> hold = new LinkedHashMap<>();
                hold.put("holdId", holdId.toString());
                hold.put("state", "HELD");
                hold.put("eventId", eventId);
                hold.put("sectionId", req.sectionId());
                hold.put("quantity", req.quantity());
                hold.put("seatIds", seatIds);
                hold.put("expiresAt", expiresAt.toString());
                hold.put("extensionCount", 0);
                hold.put("serverTime", Instant.now().toString());
                return remember(idemKey, "acquire", hash, holdId, ResponseEntity.status(201).body(hold));
            });
        } catch (SeatAllocator.InvalidSelection e) {
            compensateRedis(eventId, req.sectionId(), holdId, req.quantity());
            return rememberDetached(idemKey, "acquire", hash, holdId,
                    error(400, "invalid_seat_selection", "assigned seats must be unique, valid, and match quantity", traceId), traceId);
        } catch (SeatAllocator.SeatGone | org.springframework.dao.DuplicateKeyException e) {
            compensateRedis(eventId, req.sectionId(), holdId, req.quantity());
            return rememberDetached(idemKey, "acquire", hash, holdId,
                    error(409, "seat_unavailable", "selected seats are no longer available", traceId), traceId);
        } catch (CapacityGone e) {
            compensateRedis(eventId, req.sectionId(), holdId, req.quantity());
            return rememberDetached(idemKey, "acquire", hash, holdId,
                    error(409, "sold_out", "not enough capacity", traceId), traceId);
        } catch (Exception e) {
            compensateRedis(eventId, req.sectionId(), holdId, req.quantity());
            ResponseEntity<?> raced = replay(idemKey, "acquire", hash, traceId);
            if (raced != null) return raced;
            List<Map<String, Object>> legacy = jdbc.query(
                            "SELECT h.hold_id, h.state, h.expires_at, h.event_id, h.section_id, h.quantity, h.request_hash, " +
                "coalesce((SELECT json_agg(a.seat_id ORDER BY a.id)::text FROM seat_allocation a WHERE a.hold_id = h.hold_id), '[]') AS seat_ids " +
                "FROM holds h WHERE h.idempotency_key = ?",
                    this::holdSummary, idemKey);
            if (!legacy.isEmpty()) {
                if (!legacyHash.equals(legacy.get(0).get("requestHash"))) {
                    return error(409, "idempotency_conflict", "same key with different payload", traceId);
                }
                return holdResponse(legacy.get(0));
            }
            return error(500, "internal_error", "could not persist hold", traceId);
        }
    }

    private record Section(int capacity, boolean assigned) {}

    private Map<String, Object> holdSummary(java.sql.ResultSet rs, int n) throws java.sql.SQLException {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("holdId", rs.getObject("hold_id").toString());
        row.put("state", rs.getString("state"));
        row.put("expiresAt", rs.getTimestamp("expires_at").toInstant());
        row.put("eventId", rs.getString("event_id"));
        row.put("sectionId", rs.getString("section_id"));
        row.put("quantity", rs.getInt("quantity"));
        row.put("seatIds", SeatAllocator.parseSeats(rs.getString("seat_ids")));
        row.put("requestHash", rs.getString("request_hash"));
        return row;
    }

    private ResponseEntity<?> holdResponse(Map<String, Object> row) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("holdId", row.get("holdId"));
        body.put("state", row.get("state"));
        body.put("eventId", row.get("eventId"));
        body.put("sectionId", row.get("sectionId"));
        body.put("quantity", row.get("quantity"));
        body.put("seatIds", row.get("seatIds"));
        body.put("expiresAt", row.get("expiresAt").toString());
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
        if (state.equals("EXPIRED") || (state.equals("HELD") && !((Instant) hold.get("expiresAt")).isAfter(Instant.now()))) {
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
        String hash = operationHash("confirm", holdId);
        ResponseEntity<?> replay = replay(idemKey, "confirm", hash, traceId);
        if (replay != null) return replay;
        try {
            return tx.execute(status -> {
                List<Map<String, Object>> rows = jdbc.query(
                        "SELECT hold_id, event_id, section_id, account_id, quantity, state, expires_at, extension_count FROM holds WHERE hold_id = ? FOR UPDATE",
                        this::holdDetailRow, holdId);
                if (rows.isEmpty()) return remember(idemKey, "confirm", hash, holdId,
                        error(404, "not_found", "unknown hold", traceId));
                Map<String, Object> hold = rows.get(0);
                ResponseEntity<?> racedReplay = replay(idemKey, "confirm", hash, traceId);
                if (racedReplay != null) return racedReplay;
                String state = (String) hold.get("state");
                if (isExpired(hold)) return remember(idemKey, "confirm", hash, holdId,
                        error(410, "hold_expired", "hold has expired", traceId));
                if (state.equals("SOLD")) return remember(idemKey, "confirm", hash, holdId, holdDetail(hold));
                if (!state.equals("HELD")) return remember(idemKey, "confirm", hash, holdId,
                        error(409, "invalid_state", "hold is " + state, traceId));
                int updated = jdbc.update("UPDATE holds SET state = 'SOLD' WHERE hold_id = ? AND state = 'HELD'", holdId);
                if (updated != 1) throw new IllegalStateException("hold state changed while locked");
                jdbc.update("UPDATE seat_allocation SET state = 'SOLD' WHERE hold_id = ?", holdId);
                int counters = jdbc.update("UPDATE section_capacity SET held = held - ?, sold = sold + ? " +
                                "WHERE event_id = ? AND section_id = ? AND held >= ?",
                        hold.get("quantity"), hold.get("quantity"), hold.get("eventId"), hold.get("sectionId"),
                        hold.get("quantity"));
                if (counters != 1) throw new IllegalStateException("invalid capacity transition");
                audit(holdId, "HELD", "SOLD", "payment_confirmed", traceId, Map.of());
                outbox("inventory.seat.sold", traceId, Map.of("hold_id", holdId.toString(), "event_id", hold.get("eventId"),
                        "section_id", hold.get("sectionId"), "quantity", hold.get("quantity"), "account_id", hold.get("accountId")));
                hold.put("state", "SOLD");
                return remember(idemKey, "confirm", hash, holdId, holdDetail(hold));
            });
        } catch (Exception e) {
            ResponseEntity<?> raced = replay(idemKey, "confirm", hash, traceId);
            if (raced != null) return raced;
            throw e;
        }
    }

    @PostMapping("/holds/{holdId}/extend")
    public ResponseEntity<?> extend(@PathVariable UUID holdId,
                                    @RequestHeader(value = "Idempotency-Key", required = false) String idemKey,
                                    @RequestAttribute(value = "traceId", required = false) String traceId) {
        if (idemKey == null || idemKey.isBlank()) return error(400, "bad_request", "Idempotency-Key is required", traceId);
        Span.current().setAttribute("hold_id", holdId.toString());
        String hash = operationHash("extend", holdId);
        ResponseEntity<?> replay = replay(idemKey, "extend", hash, traceId);
        if (replay != null) return replay;
        try {
            return tx.execute(status -> {
                List<Map<String, Object>> rows = jdbc.query(
                        "SELECT hold_id, event_id, section_id, account_id, quantity, state, expires_at, extension_count FROM holds WHERE hold_id = ? FOR UPDATE",
                        this::holdDetailRow, holdId);
                if (rows.isEmpty()) return remember(idemKey, "extend", hash, holdId,
                        error(404, "not_found", "unknown hold", traceId));
                Map<String, Object> hold = rows.get(0);
                ResponseEntity<?> racedReplay = replay(idemKey, "extend", hash, traceId);
                if (racedReplay != null) return racedReplay;
                String state = (String) hold.get("state");
                if (isExpired(hold)) return remember(idemKey, "extend", hash, holdId,
                        error(410, "hold_expired", "hold has expired", traceId));
                if (!state.equals("HELD")) return remember(idemKey, "extend", hash, holdId,
                        error(409, "invalid_state", "hold is " + state, traceId));
                if ((int) hold.get("extensionCount") != 0) return remember(idemKey, "extend", hash, holdId,
                        error(409, "already_extended", "hold has already been extended", traceId));

                Instant previousExpiry = (Instant) hold.get("expiresAt");
                Instant expiresAt = previousExpiry.plusSeconds(HOLD_EXTENSION_SECONDS);
                long ttlMillis = Math.max(1, expiresAt.toEpochMilli() - Instant.now().toEpochMilli());
                Long extended;
                try {
                    extended = redis.execute(EXTEND, List.of("inv:hold:" + holdId), holdId.toString(), String.valueOf(ttlMillis));
                } catch (Exception e) {
                    throw new CacheUnavailable();
                }
                if (extended == null || extended != 1) throw new CacheUnavailable();

                int updated = jdbc.update("UPDATE holds SET expires_at = ?, extension_count = extension_count + 1 " +
                                "WHERE hold_id = ? AND state = 'HELD' AND extension_count = 0 AND expires_at = ?",
                        Timestamp.from(expiresAt), holdId, Timestamp.from(previousExpiry));
                if (updated != 1) throw new IllegalStateException("hold extension changed while locked");
                jdbc.update("UPDATE seat_allocation SET expires_at = ? WHERE hold_id = ? AND state = 'HELD'",
                        Timestamp.from(expiresAt), holdId);
                hold.put("expiresAt", expiresAt);
                hold.put("extensionCount", 1);
                audit(holdId, "HELD", "HELD", "extended", traceId, Map.of(
                        "previous_expires_at", previousExpiry.toString(), "expires_at", expiresAt.toString(),
                        "extension_seconds", HOLD_EXTENSION_SECONDS));
                outbox("inventory.hold.extended", traceId, Map.of(
                        "hold_id", holdId.toString(), "event_id", hold.get("eventId"), "section_id", hold.get("sectionId"),
                        "previous_expires_at", previousExpiry.toString(), "expires_at", expiresAt.toString(),
                        "extension_seconds", HOLD_EXTENSION_SECONDS));
                // Held/available/sold counters are deliberately untouched.
                return remember(idemKey, "extend", hash, holdId, holdDetail(hold));
            });
        } catch (CacheUnavailable e) {
            return rememberDetached(idemKey, "extend", hash, holdId,
                    error(503, "cache_unavailable", "inventory cache unavailable or hold TTL has expired", traceId), traceId);
        } catch (Exception e) {
            ResponseEntity<?> raced = replay(idemKey, "extend", hash, traceId);
            if (raced != null) return raced;
            throw e;
        }
    }

    @PostMapping("/holds/{holdId}/release")
    public ResponseEntity<?> release(@PathVariable UUID holdId,
                                     @RequestHeader(value = "Idempotency-Key", required = false) String idemKey,
                                     @RequestAttribute(value = "traceId", required = false) String traceId) {
        if (idemKey == null || idemKey.isBlank()) return error(400, "bad_request", "Idempotency-Key is required", traceId);
        Span.current().setAttribute("hold_id", holdId.toString());
        String hash = operationHash("release", holdId);
        ResponseEntity<?> replay = replay(idemKey, "release", hash, traceId);
        if (replay != null) return replay;
        try {
            ReleaseResult result = tx.execute(status -> {
                List<Map<String, Object>> rows = jdbc.query(
                        "SELECT hold_id, event_id, section_id, account_id, quantity, state, expires_at, extension_count FROM holds WHERE hold_id = ? FOR UPDATE",
                        this::holdDetailRow, holdId);
                if (rows.isEmpty()) return new ReleaseResult(null,
                        remember(idemKey, "release", hash, holdId, error(404, "not_found", "unknown hold", traceId)));
                Map<String, Object> hold = rows.get(0);
                ResponseEntity<?> racedReplay = replay(idemKey, "release", hash, traceId);
                if (racedReplay != null) return new ReleaseResult(null, racedReplay);
                String state = (String) hold.get("state");
                if (isExpired(hold)) return new ReleaseResult(null,
                        remember(idemKey, "release", hash, holdId, error(410, "hold_expired", "hold has expired", traceId)));
                if (state.equals("SOLD")) return new ReleaseResult(null,
                        remember(idemKey, "release", hash, holdId, error(409, "already_sold", "hold is already sold", traceId)));
                if (state.equals("RELEASED")) return new ReleaseResult(null,
                        remember(idemKey, "release", hash, holdId, ResponseEntity.noContent().build()));
                jdbc.update("UPDATE holds SET state = 'RELEASED' WHERE hold_id = ?", holdId);
                jdbc.update("UPDATE seat_allocation SET state = 'RELEASED' WHERE hold_id = ?", holdId);
                int updated = jdbc.update("UPDATE section_capacity SET held = held - ? WHERE event_id = ? AND section_id = ? AND held >= ?",
                        hold.get("quantity"), hold.get("eventId"), hold.get("sectionId"), hold.get("quantity"));
                if (updated != 1) throw new IllegalStateException("invalid capacity transition");
                audit(holdId, "HELD", "RELEASED", "buyer_request", traceId, Map.of());
                outbox("inventory.hold.released", traceId, Map.of("hold_id", holdId.toString(), "reason", "buyer_request"));
                return new ReleaseResult(hold, remember(idemKey, "release", hash, holdId, ResponseEntity.noContent().build()));
            });
            if (result != null && result.hold() != null) {
                // Replaying a stored 204 never executes this path, so Redis is
                // credited exactly once for a given ledger transition.
                compensationRedisRelease(result.hold());
            }
            return result == null ? error(500, "internal_error", "could not release hold", traceId) : result.response();
        } catch (Exception e) {
            ResponseEntity<?> raced = replay(idemKey, "release", hash, traceId);
            if (raced != null) return raced;
            throw e;
        }
    }

    private record ReleaseResult(Map<String, Object> hold, ResponseEntity<?> response) {}

    private void compensationRedisRelease(Map<String, Object> hold) {
        try {
            redis.opsForValue().increment(capKey((String) hold.get("eventId"), (String) hold.get("sectionId")), (Integer) hold.get("quantity"));
            redis.delete("inv:hold:" + hold.get("holdId"));
        } catch (Exception ignored) {
        }
    }

    @Scheduled(fixedDelay = 10_000)
    public void expireHolds() {
        try {
            List<Map<String, Object>> expired = tx.execute(status -> {
                List<Map<String, Object>> rows = jdbc.query(
                        "UPDATE holds SET state = 'EXPIRED' WHERE state = 'HELD' AND expires_at < now() " +
                        "RETURNING hold_id, event_id, section_id, account_id, quantity, trace_id",
                        (rs, n) -> Map.of("holdId", rs.getObject("hold_id").toString(), "eventId", rs.getString("event_id"),
                                "sectionId", rs.getString("section_id"), "accountId", rs.getString("account_id"),
                                "quantity", rs.getInt("quantity"), "traceId", Objects.requireNonNullElse(rs.getString("trace_id"), "")));
                for (Map<String, Object> row : rows) {
                    UUID holdId = UUID.fromString((String) row.get("holdId"));
                    jdbc.update("UPDATE seat_allocation SET state = 'EXPIRED' WHERE hold_id = ?", holdId);
                    int updated = jdbc.update("UPDATE section_capacity SET held = held - ? WHERE event_id = ? AND section_id = ? AND held >= ?",
                            row.get("quantity"), row.get("eventId"), row.get("sectionId"), row.get("quantity"));
                    if (updated != 1) throw new IllegalStateException("invalid capacity transition");
                    String traceId = ((String) row.get("traceId")).isEmpty() ? null : (String) row.get("traceId");
                    audit(holdId, "HELD", "EXPIRED", "ttl", traceId, Map.of());
                    outbox("inventory.hold.expired", traceId, Map.of("hold_id", row.get("holdId"), "reason", "ttl"));
                }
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
            }
        } catch (Exception ignored) {
        }
    }

    private boolean isExpired(Map<String, Object> hold) {
        String state = (String) hold.get("state");
        return state.equals("EXPIRED") || (state.equals("HELD") && !((Instant) hold.get("expiresAt")).isAfter(Instant.now()));
    }

    private Map<String, Object> holdDetailRow(java.sql.ResultSet rs, int n) throws java.sql.SQLException {
        Map<String, Object> hold = new LinkedHashMap<>();
        hold.put("holdId", rs.getObject("hold_id").toString());
        hold.put("eventId", rs.getString("event_id"));
        hold.put("sectionId", rs.getString("section_id"));
        hold.put("accountId", rs.getString("account_id"));
        hold.put("quantity", rs.getInt("quantity"));
        hold.put("state", rs.getString("state"));
        hold.put("expiresAt", rs.getTimestamp("expires_at").toInstant());
        hold.put("extensionCount", rs.getInt("extension_count"));
        return hold;
    }

    private ResponseEntity<?> holdDetail(Map<String, Object> hold) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("holdId", hold.get("holdId"));
        body.put("state", hold.get("state"));
        body.put("eventId", hold.get("eventId"));
        body.put("sectionId", hold.get("sectionId"));
        body.put("quantity", hold.get("quantity"));
        body.put("expiresAt", hold.get("expiresAt").toString());
        body.put("extensionCount", hold.get("extensionCount"));
        body.put("serverTime", Instant.now().toString());
        return ResponseEntity.ok(body);
    }

    private String operationHash(String operation, UUID holdId) {
        return AdmissionToken.requestHash(operation, holdId.toString());
    }

    private ResponseEntity<?> replay(String key, String operation, String hash, String traceId) {
        List<Map<String, Object>> rows = jdbc.query(
                "SELECT operation, request_hash, response_status, response_body FROM hold_idempotency WHERE idempotency_key = ?",
                (rs, n) -> Map.of("operation", rs.getString("operation"), "requestHash", rs.getString("request_hash"),
                        "status", rs.getInt("response_status"), "body", rs.getString("response_body")), key);
        if (rows.isEmpty()) return null;
        Map<String, Object> row = rows.get(0);
        if (!operation.equals(row.get("operation")) || !hash.equals(row.get("requestHash"))) {
            return error(409, "idempotency_conflict", "same key with different operation or payload", traceId);
        }
        try {
            int status = (int) row.get("status");
            JsonNode body = json.readTree((String) row.get("body"));
            if (status == 204) return ResponseEntity.noContent().build();
            return ResponseEntity.status(status).body(body);
        } catch (Exception e) {
            throw new IllegalStateException("stored idempotency response is invalid", e);
        }
    }

    private ResponseEntity<?> remember(String key, String operation, String hash, UUID holdId, ResponseEntity<?> response) {
        try {
            jdbc.update("INSERT INTO hold_idempotency (hold_id, idempotency_key, operation, request_hash, response_status, response_body) " +
                            "VALUES (?, ?, ?, ?, ?, ?)",
                    holdId, key, operation, hash, response.getStatusCode().value(), json.writeValueAsString(response.getBody()));
            return response;
        } catch (Exception e) {
            throw new IllegalStateException("idempotency response write failed", e);
        }
    }

    private ResponseEntity<?> rememberDetached(String key, String operation, String hash, UUID holdId,
                                               ResponseEntity<?> response, String traceId) {
        try {
            return tx.execute(status -> {
                ResponseEntity<?> existing = replay(key, operation, hash, traceId);
                return existing != null ? existing : remember(key, operation, hash, holdId, response);
            });
        } catch (Exception e) {
            ResponseEntity<?> existing = replay(key, operation, hash, traceId);
            if (existing != null) return existing;
            throw e;
        }
    }

    private void audit(UUID holdId, String fromState, String toState, String reason, String traceId, Map<String, Object> details) {
        try {
            jdbc.update("INSERT INTO seat_hold_events (id, hold_id, from_state, to_state, reason, trace_id, details) " +
                            "VALUES (?, ?, ?, ?, ?, ?, ?::jsonb)",
                    Uuid7.next(), holdId, fromState, toState, reason, traceId, json.writeValueAsString(details));
        } catch (Exception e) {
            throw new IllegalStateException("hold audit write failed", e);
        }
    }

    private void outbox(String type, String traceId, Map<String, Object> data) {
        try {
            jdbc.update("INSERT INTO outbox_event (id, type, trace_id, parent_span_id, data) VALUES (?, ?, ?, ?, ?::jsonb)",
                    Uuid7.next(), type, traceId, Span.current().getSpanContext().getSpanId(), json.writeValueAsString(data));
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
    static class CacheUnavailable extends RuntimeException {}
}
