package com.ticketing.inventory;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

/** Real PostgreSQL/Redis lifecycle checks; disabled in the unit-test-only run. */
@SpringBootTest(properties = {
        "spring.datasource.url=${SPRING_DATASOURCE_URL:jdbc:postgresql://localhost:5432/inventory}",
        "spring.datasource.username=${SPRING_DATASOURCE_USERNAME:inventory_app}",
        "spring.datasource.password=${SPRING_DATASOURCE_PASSWORD:inventory_app}",
        "spring.data.redis.url=${REDIS_URL:redis://localhost:6379}",
        "app.admission-secret=lifecycle-test-secret",
        "app.charge-key=lifecycle-charge-key",
        "app.hold-ttl-seconds=600",
        "management.otlp.tracing.endpoint=http://localhost:1/v1/traces"
})
@AutoConfigureMockMvc
@EnabledIfEnvironmentVariable(named = "INVENTORY_INTEGRATION_TEST", matches = "true")
@org.junit.jupiter.api.TestMethodOrder(org.junit.jupiter.api.MethodOrderer.OrderAnnotation.class)
class InventoryLifecycleIntegrationTest {
    private static final String EVENT = "lifecycle-event";
    private static final String SECTION = "ga";
    private static final String ACCOUNT = "lifecycle-account";

    @Autowired MockMvc http;
    @Autowired JdbcTemplate jdbc;
    @Autowired StringRedisTemplate redis;
    @Autowired ObjectMapper json;
    @Autowired javax.sql.DataSource dataSource;

    @BeforeEach
    void resetFixture() throws Exception {
        jdbc.update("DELETE FROM hold_idempotency");
        jdbc.update("DELETE FROM seat_hold_events");
        jdbc.update("DELETE FROM outbox_event");
        jdbc.update("DELETE FROM seat_allocation");
        jdbc.update("DELETE FROM holds");
        jdbc.update("DELETE FROM section_capacity");
        jdbc.update("INSERT INTO section_capacity (event_id, section_id, capacity, sold, held, price_minor) VALUES (?, ?, 10, 0, 0, 1000)", EVENT, SECTION);
        try (var connection = redis.getConnectionFactory().getConnection()) {
            connection.serverCommands().flushDb();
        }
        redis.opsForValue().set("inv:cap:" + EVENT + ":" + SECTION, "10");
    }

    @Test
    @org.junit.jupiter.api.Order(-100)
    void schemaInitializationIsRepeatableOnExistingLifecycleData() throws Exception {
        acquire("acquire-repeat-schema");
        var populator = new org.springframework.jdbc.datasource.init.ResourceDatabasePopulator(
                new org.springframework.core.io.ClassPathResource("schema.sql"));
        populator.execute(dataSource);
        assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM holds", Integer.class));
        assertEquals(1, count("seat_hold_events", "reason", "acquired"));
        assertCounters(0, 1);
    }

    @Test
    void extensionIsExactly300SecondsAndReplaysSameSuccessWithoutChangingCapacity() throws Exception {
        JsonNode acquired = acquire("acquire-extended");
        UUID holdId = UUID.fromString(acquired.path("holdId").asText());
        Instant originalExpiry = Instant.parse(acquired.path("expiresAt").asText());
        long originalTtl = redis.getExpire("inv:hold:" + holdId, java.util.concurrent.TimeUnit.MILLISECONDS);

        MvcResult first = mutation(holdId, "extend", "extend-once", 200);
        JsonNode extended = body(first);
        assertEquals("HELD", extended.path("state").asText());
        assertEquals(1, extended.path("extensionCount").asInt());
        assertEquals(originalExpiry.plusSeconds(300), Instant.parse(extended.path("expiresAt").asText()));
        MvcResult replay = mutation(holdId, "extend", "extend-once", 200);
        assertEquals(first.getResponse().getContentAsString(), replay.getResponse().getContentAsString());

        long extendedTtl = redis.getExpire("inv:hold:" + holdId, java.util.concurrent.TimeUnit.MILLISECONDS);
        assertTrue(extendedTtl > originalTtl + 250_000, "Redis TTL must increase by approximately 300 seconds");
        assertTrue(extendedTtl <= 900_000, "Redis TTL must not exceed the original TTL plus 300 seconds");
        assertEquals(Timestamp.from(originalExpiry.plusSeconds(300)).toInstant(),
                jdbc.queryForObject("SELECT expires_at FROM seat_allocation WHERE hold_id = ?", Timestamp.class, holdId).toInstant());
        assertCounters(0, 1);
        assertEquals(1, count("seat_hold_events", "reason", "extended"));
        assertEquals(1, count("outbox_event", "type", "inventory.hold.extended"));

        MvcResult second = mutation(holdId, "extend", "extend-twice", 409);
        assertEquals("already_extended", body(second).path("code").asText());
        assertEquals(second.getResponse().getContentAsString(), mutation(holdId, "extend", "extend-twice", 409).getResponse().getContentAsString());
        assertEquals(1, count("seat_hold_events", "reason", "extended"));
        assertEquals(1, count("outbox_event", "type", "inventory.hold.extended"));
        assertCounters(0, 1);
        assertThrows(org.springframework.dao.DataAccessException.class,
                () -> jdbc.update("UPDATE holds SET extension_count = 2 WHERE hold_id = ?", holdId));
    }

    @Test
    void concurrentSameKeyAcquireCompensatesLosingRedisReservations() throws Exception {
        ExecutorService executor = Executors.newFixedThreadPool(6);
        try {
            List<Callable<MvcResult>> calls = new ArrayList<>();
            for (int i = 0; i < 6; i++) calls.add(() -> acquireResult("concurrent-acquire", 201));
            List<Future<MvcResult>> results = executor.invokeAll(calls);
            String expected = results.get(0).get().getResponse().getContentAsString();
            for (Future<MvcResult> result : results) {
                assertEquals(expected, result.get().getResponse().getContentAsString());
            }
        } finally {
            executor.shutdownNow();
        }
        assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM holds", Integer.class));
        assertEquals(1, count("seat_hold_events", "reason", "acquired"));
        assertEquals(1, count("outbox_event", "type", "inventory.hold.created"));
        assertCounters(0, 1);
        assertEquals("9", redis.opsForValue().get("inv:cap:" + EVENT + ":" + SECTION));
    }

    @Test
    void acquireSuccessIsStoredAndReplayedExactlyAfterLaterTransitions() throws Exception {
        JsonNode acquiredNode = acquire("acquire-stable");
        UUID holdId = UUID.fromString(acquiredNode.path("holdId").asText());
        MvcResult original = lastAcquire;
        mutation(holdId, "extend", "extend-after-acquire", 200);
        MvcResult replay = acquireResult("acquire-stable", 201);
        assertEquals(original.getResponse().getContentAsString(), replay.getResponse().getContentAsString());
        MvcResult conflict = http.perform(post("/events/{eventId}/holds", EVENT)
                        .header("Idempotency-Key", "acquire-stable")
                        .header("X-Admission-Token", admissionToken())
                        .contentType("application/json")
                        .content("{\"accountId\":\"" + ACCOUNT + "\",\"sectionId\":\"" + SECTION + "\",\"quantity\":2}"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isConflict())
                .andReturn();
        assertEquals("idempotency_conflict", body(conflict).path("code").asText());
        assertEquals(1, count("seat_hold_events", "reason", "acquired"));
        assertEquals(1, count("outbox_event", "type", "inventory.hold.created"));
        assertCounters(0, 1);
    }

    @Test
    void concurrentDifferentKeysDoNotOversellOrLeaveNegativeCounters() throws Exception {
        Map<Integer, MvcResult> originals = new HashMap<>();
        ExecutorService executor = Executors.newFixedThreadPool(16);
        try {
            List<Callable<MvcResult>> calls = new ArrayList<>();
            for (int i = 0; i < 16; i++) {
                int request = i;
                calls.add(() -> http.perform(post("/events/{eventId}/holds", EVENT)
                                .header("Idempotency-Key", "capacity-race-" + request)
                                .header("X-Admission-Token", admissionToken())
                                .contentType("application/json")
                                .content("{\"accountId\":\"" + ACCOUNT + "\",\"sectionId\":\"" + SECTION + "\",\"quantity\":1}"))
                        .andReturn());
            }
            int acquired = 0;
            int soldOut = 0;
            List<Future<MvcResult>> futures = executor.invokeAll(calls);
            for (int i = 0; i < futures.size(); i++) {
                MvcResult original = futures.get(i).get();
                originals.put(i, original);
                int status = original.getResponse().getStatus();
                assertTrue(status == 201 || status == 409, () -> "unexpected acquire status " + status);
                if (status == 201) acquired++; else soldOut++;
            }
            assertEquals(10, acquired);
            assertEquals(6, soldOut);
        } finally {
            executor.shutdownNow();
        }
        assertCounters(0, 10);
        assertEquals("0", redis.opsForValue().get("inv:cap:" + EVENT + ":" + SECTION));
        assertEquals(10, count("seat_hold_events", "reason", "acquired"));
        assertEquals(10, count("outbox_event", "type", "inventory.hold.created"));
        for (Map.Entry<Integer, MvcResult> entry : originals.entrySet()) {
            MvcResult original = entry.getValue();
            MvcResult replay = acquireResult("capacity-race-" + entry.getKey(), original.getResponse().getStatus());
            assertEquals(original.getResponse().getContentAsString(), replay.getResponse().getContentAsString());
        }
    }

    @Test
    void soldOutResponseIsReplayedAfterCapacityBecomesAvailable() throws Exception {
        jdbc.update("UPDATE section_capacity SET capacity = 0 WHERE event_id = ? AND section_id = ?", EVENT, SECTION);
        redis.opsForValue().set("inv:cap:" + EVENT + ":" + SECTION, "0");
        MvcResult soldOut = acquireResult("sold-out-stable", 409);
        assertEquals("sold_out", body(soldOut).path("code").asText());

        jdbc.update("UPDATE section_capacity SET capacity = 10 WHERE event_id = ? AND section_id = ?", EVENT, SECTION);
        redis.opsForValue().set("inv:cap:" + EVENT + ":" + SECTION, "10");
        MvcResult replay = acquireResult("sold-out-stable", 409);
        assertEquals(soldOut.getResponse().getContentAsString(), replay.getResponse().getContentAsString());
        assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM holds", Integer.class));
        assertCounters(0, 0);
    }

    @Test
    void missingRedisHoldRollsBackAndReplaysOriginal503AfterCacheRecovery() throws Exception {
        UUID holdId = UUID.fromString(acquire("acquire-cache-missing").path("holdId").asText());
        Instant originalExpiry = jdbc.queryForObject("SELECT expires_at FROM holds WHERE hold_id = ?", Timestamp.class, holdId).toInstant();
        redis.delete("inv:hold:" + holdId);
        MvcResult failure = mutation(holdId, "extend", "extend-cache-stable", 503);
        assertEquals("cache_unavailable", body(failure).path("code").asText());
        assertEquals(0, jdbc.queryForObject("SELECT extension_count FROM holds WHERE hold_id = ?", Integer.class, holdId));
        assertEquals(originalExpiry, jdbc.queryForObject("SELECT expires_at FROM holds WHERE hold_id = ?", Timestamp.class, holdId).toInstant());

        redis.opsForValue().set("inv:hold:" + holdId, holdId.toString(), Duration.ofSeconds(600));
        MvcResult replay = mutation(holdId, "extend", "extend-cache-stable", 503);
        assertEquals(failure.getResponse().getContentAsString(), replay.getResponse().getContentAsString());
        assertEquals(0, jdbc.queryForObject("SELECT extension_count FROM holds WHERE hold_id = ?", Integer.class, holdId));
        assertEquals(0, count("seat_hold_events", "reason", "extended"));
        assertEquals(0, count("outbox_event", "type", "inventory.hold.extended"));
        assertCounters(0, 1);
    }

    @Test
    void sameReusedKeyAcrossOperationsConflictsWithoutMutatingHold() throws Exception {
        UUID holdId = UUID.fromString(acquire("shared-operation-key").path("holdId").asText());
        MvcResult conflict = mutation(holdId, "extend", "shared-operation-key", 409);
        assertEquals("idempotency_conflict", body(conflict).path("code").asText());
        assertEquals(0, jdbc.queryForObject("SELECT extension_count FROM holds WHERE hold_id = ?", Integer.class, holdId));
        assertEquals(0, count("seat_hold_events", "reason", "extended"));
        assertCounters(0, 1);
    }

    @Test
    void expiredHoldOperationsReturn410AndSweeperReclaimsExactlyOnce() throws Exception {
        UUID holdId = UUID.fromString(acquire("acquire-expired").path("holdId").asText());
        Instant past = Instant.now().minusSeconds(2);
        jdbc.update("UPDATE holds SET expires_at = ? WHERE hold_id = ?", Timestamp.from(past), holdId);
        jdbc.update("UPDATE seat_allocation SET expires_at = ? WHERE hold_id = ?", Timestamp.from(past), holdId);

        for (String operation : List.of("extend", "confirm", "release")) {
            MvcResult result = mutation(holdId, operation, "expired-" + operation, 410);
            assertEquals("hold_expired", body(result).path("code").asText());
            assertEquals(result.getResponse().getContentAsString(), mutation(holdId, operation, "expired-" + operation, 410).getResponse().getContentAsString());
        }
        inventory.expireHolds();
        inventory.expireHolds();
        assertEquals("EXPIRED", jdbc.queryForObject("SELECT state FROM holds WHERE hold_id = ?", String.class, holdId));
        assertCounters(0, 0);
        assertEquals("10", redis.opsForValue().get("inv:cap:" + EVENT + ":" + SECTION));
        assertFalse(redis.hasKey("inv:hold:" + holdId));
        assertEquals(1, count("seat_hold_events", "reason", "ttl"));
        assertEquals(1, count("outbox_event", "type", "inventory.hold.expired"));
        assertEquals(0, jdbc.queryForObject("SELECT extension_count FROM holds WHERE hold_id = ?", Integer.class, holdId));
    }

    @Test
    void confirmReplayHasOneTransitionAuditAndEventAndPreservesCapacityInvariant() throws Exception {
        UUID holdId = UUID.fromString(acquire("acquire-confirm").path("holdId").asText());
        MvcResult confirmed = mutation(holdId, "confirm", "confirm-once", 200);
        assertEquals("SOLD", body(confirmed).path("state").asText());
        assertEquals(confirmed.getResponse().getContentAsString(), mutation(holdId, "confirm", "confirm-once", 200).getResponse().getContentAsString());
        assertCounters(1, 0);
        assertEquals(1, count("seat_hold_events", "reason", "payment_confirmed"));
        assertEquals(1, count("outbox_event", "type", "inventory.seat.sold"));
        mutation(holdId, "extend", "extend-sold", 409);
        assertCounters(1, 0);
    }

    @Test
    void releaseReplayCreditsCapacityAndEmitsAuditOnlyOnce() throws Exception {
        UUID holdId = UUID.fromString(acquire("acquire-release").path("holdId").asText());
        MvcResult released = mutation(holdId, "release", "release-once", 204);
        assertEquals("", released.getResponse().getContentAsString());
        mutation(holdId, "release", "release-once", 204);
        assertCounters(0, 0);
        assertEquals("10", redis.opsForValue().get("inv:cap:" + EVENT + ":" + SECTION));
        assertEquals(1, count("seat_hold_events", "reason", "buyer_request"));
        assertEquals(1, count("outbox_event", "type", "inventory.hold.released"));
    }

    @Test
    void concurrentSameKeyExtensionProducesOneMutationAndIdenticalResponses() throws Exception {
        UUID holdId = UUID.fromString(acquire("acquire-concurrent-extension").path("holdId").asText());
        ExecutorService executor = Executors.newFixedThreadPool(6);
        try {
            List<Callable<MvcResult>> calls = new ArrayList<>();
            for (int i = 0; i < 6; i++) calls.add(() -> mutation(holdId, "extend", "concurrent-extension", 200));
            List<Future<MvcResult>> results = executor.invokeAll(calls);
            String expected = results.get(0).get().getResponse().getContentAsString();
            for (Future<MvcResult> result : results) {
                assertEquals(expected, result.get().getResponse().getContentAsString());
            }
        } finally {
            executor.shutdownNow();
        }
        assertEquals(1, jdbc.queryForObject("SELECT extension_count FROM holds WHERE hold_id = ?", Integer.class, holdId));
        assertEquals(1, count("seat_hold_events", "reason", "extended"));
        assertEquals(1, count("outbox_event", "type", "inventory.hold.extended"));
        assertCounters(0, 1);
    }

    @Test
    void concurrentDifferentExtensionKeysCannotExtendTwice() throws Exception {
        UUID holdId = UUID.fromString(acquire("acquire-extension-race").path("holdId").asText());
        Instant originalExpiry = jdbc.queryForObject("SELECT expires_at FROM holds WHERE hold_id = ?", Timestamp.class, holdId).toInstant();
        ExecutorService executor = Executors.newFixedThreadPool(2);
        try {
            List<Future<MvcResult>> results = executor.invokeAll(List.of(
                    () -> http.perform(post("/holds/{holdId}/extend", holdId).header("Idempotency-Key", "extension-race-a")).andReturn(),
                    () -> http.perform(post("/holds/{holdId}/extend", holdId).header("Idempotency-Key", "extension-race-b")).andReturn()));
            List<Integer> statuses = new ArrayList<>();
            for (Future<MvcResult> result : results) statuses.add(result.get().getResponse().getStatus());
            // MockMvc expectation must accept either scheduling outcome.
            assertEquals(List.of(200, 409), statuses.stream().sorted().toList());
        } finally {
            executor.shutdownNow();
        }
        Instant expiry = jdbc.queryForObject("SELECT expires_at FROM holds WHERE hold_id = ?", Timestamp.class, holdId).toInstant();
        assertEquals(originalExpiry.plusSeconds(300), expiry);
        assertEquals(1, jdbc.queryForObject("SELECT extension_count FROM holds WHERE hold_id = ?", Integer.class, holdId));
        assertEquals(1, count("seat_hold_events", "reason", "extended"));
        assertEquals(1, count("outbox_event", "type", "inventory.hold.extended"));
        assertCounters(0, 1);
    }

    // MockMvc's last acquire body is retained only to compare the complete 201
    // response, including serverTime, with a post-transition idempotent replay.
    private MvcResult lastAcquire;

    private JsonNode acquire(String key) throws Exception {
        lastAcquire = acquireResult(key, 201);
        return body(lastAcquire);
    }

    private MvcResult acquireResult(String key, int status) throws Exception {
        return http.perform(post("/events/{eventId}/holds", EVENT)
                        .header("Idempotency-Key", key)
                        .header("X-Admission-Token", admissionToken())
                        .contentType("application/json")
                        .content("{\"accountId\":\"" + ACCOUNT + "\",\"sectionId\":\"" + SECTION + "\",\"quantity\":1}"))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().is(status))
                .andReturn();
    }

    private MvcResult mutation(UUID holdId, String operation, String key, int status) throws Exception {
        return http.perform(post("/holds/{holdId}/" + operation, holdId)
                        .header("Idempotency-Key", key))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().is(status))
                .andReturn();
    }

    private JsonNode body(MvcResult result) throws Exception {
        return json.readTree(result.getResponse().getContentAsString());
    }

    @Autowired InventoryController inventory;

    private int count(String table, String column, String value) {
        // Table/column are fixed test literals, never request input.
        return jdbc.queryForObject("SELECT count(*) FROM " + table + " WHERE " + column + " = ?", Integer.class, value);
    }

    private void assertCounters(int sold, int held) {
        var row = jdbc.queryForMap("SELECT capacity, sold, held FROM section_capacity WHERE event_id = ? AND section_id = ?", EVENT, SECTION);
        assertEquals(sold, ((Number) row.get("sold")).intValue());
        assertEquals(held, ((Number) row.get("held")).intValue());
        assertTrue(((Number) row.get("sold")).intValue() >= 0);
        assertTrue(((Number) row.get("held")).intValue() >= 0);
        assertTrue(((Number) row.get("sold")).intValue() + ((Number) row.get("held")).intValue() <= ((Number) row.get("capacity")).intValue());
    }

    private String admissionToken() throws Exception {
        String payload = Base64.getUrlEncoder().withoutPadding().encodeToString(("{\"event_id\":\"" + EVENT +
                "\",\"account_id\":\"" + ACCOUNT + "\",\"band\":1,\"exp\":" + Instant.now().plus(Duration.ofMinutes(5)).getEpochSecond() + "}")
                .getBytes(StandardCharsets.UTF_8));
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec("lifecycle-test-secret".getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        return payload + "." + Base64.getUrlEncoder().withoutPadding().encodeToString(mac.doFinal(payload.getBytes(StandardCharsets.UTF_8)));
    }
}
