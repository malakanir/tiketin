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
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;

@AutoConfigureMockMvc
@SpringBootTest(properties = {
        "spring.datasource.url=${SPRING_DATASOURCE_URL:jdbc:postgresql://localhost:5432/inventory}",
        "spring.datasource.username=${SPRING_DATASOURCE_USERNAME:inventory_app}",
        "spring.datasource.password=${SPRING_DATASOURCE_PASSWORD:inventory_app}",
        "spring.data.redis.url=${REDIS_URL:redis://localhost:6379}",
        "app.admission-secret=lifecycle-test-secret", "app.charge-key=lifecycle-charge-key",
        "app.nats-url=", "management.otlp.tracing.endpoint=http://localhost:1/v1/traces"
})
@EnabledIfEnvironmentVariable(named = "INVENTORY_INTEGRATION_TEST", matches = "true")
class InventoryAssignedSeatingIntegrationTest {
    private static final String EVENT = "assigned-seating-integration", SECTION = "stalls", ACCOUNT = "assigned-account";
    @Autowired MockMvc http;
    @Autowired JdbcTemplate jdbc;
    @Autowired StringRedisTemplate redis;
    @Autowired ObjectMapper json;

    @BeforeEach
    void seed() {
        jdbc.update("DELETE FROM hold_idempotency WHERE hold_id IN (SELECT hold_id FROM holds WHERE event_id = ?)", EVENT);
        // Failed allocations have no hold_id. Clear this fixture's stable keys so
        // a previous real-database run cannot be replayed as a current result.
        jdbc.update("DELETE FROM hold_idempotency WHERE idempotency_key IN ('race-0', 'race-1', 'race-2', 'race-3', 'race-4', 'race-5', 'automatic', 'reuse', 'release-race', 'aliased', 'duplicate')");
        jdbc.update("DELETE FROM seat_hold_events WHERE hold_id IN (SELECT hold_id FROM holds WHERE event_id = ?)", EVENT);
        jdbc.update("DELETE FROM outbox_event WHERE data->>'event_id' = ?", EVENT);
        jdbc.update("DELETE FROM seat_allocation WHERE event_id = ?", EVENT);
        jdbc.update("DELETE FROM holds WHERE event_id = ?", EVENT);
        jdbc.update("DELETE FROM section_capacity WHERE event_id = ?", EVENT);
        jdbc.update("INSERT INTO section_capacity(event_id, section_id, capacity, sold, held, price_minor, assigned) VALUES (?, ?, 200, 0, 0, 250000, true)", EVENT, SECTION);
        redis.opsForValue().set("inv:cap:" + EVENT + ":" + SECTION, "200");
    }

    @Test
    void explicitSeatsRaceReplayAndReleaseKeepTheLedgerAuthoritative() throws Exception {
        String winningKey = null;
        var executor = Executors.newFixedThreadPool(6);
        try {
            List<Callable<MvcResult>> calls = new ArrayList<>();
            for (int i = 0; i < 6; i++) {
                int n = i;
                calls.add(() -> acquire("race-" + n, Map.of("accountId", ACCOUNT, "sectionId", SECTION,
                        "quantity", 1, "seatIds", List.of("A-1")), null));
            }
            int created = 0, conflicts = 0;
            List<Future<MvcResult>> futures = executor.invokeAll(calls);
            for (int i = 0; i < futures.size(); i++) {
                MvcResult result = futures.get(i).get();
                int status = result.getResponse().getStatus();
                if (status == 201) { created++; winningKey = "race-" + i; }
                if (status == 409) conflicts++;
                assertTrue(status == 201 || status == 409, result.getResponse().getContentAsString());
            }
            assertNotNull(winningKey);
            assertEquals(1, created);
            assertEquals(5, conflicts);
        } finally { executor.shutdownNow(); }
        assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM seat_allocation WHERE event_id=? AND state='HELD'", Integer.class, EVENT));
        assertCounters(0, 1);
        String holdId = jdbc.queryForObject("SELECT hold_id::text FROM seat_allocation WHERE event_id=?", String.class, EVENT);

        MvcResult replay = acquire(winningKey, Map.of("accountId", ACCOUNT, "sectionId", SECTION,
                "quantity", 1, "seatIds", List.of("A-1")), 201);
        assertEquals(201, replay.getResponse().getStatus());
        assertEquals("A-1", body(replay).path("seatIds").get(0).asText());
        assertEquals(1, body(replay).path("seatIds").size());

        MvcResult automatic = acquire("automatic", Map.of("accountId", ACCOUNT, "sectionId", SECTION, "quantity", 2), null);
        assertEquals(2, body(automatic).path("seatIds").size());
        assertEquals("A-2", body(automatic).path("seatIds").get(0).asText());
        assertCounters(0, 3);
        http.perform(post("/holds/{id}/release", holdId).header("Idempotency-Key", "release-race"))
                .andExpect(result -> assertEquals(204, result.getResponse().getStatus()));
        MvcResult reused = acquire("reuse", Map.of("accountId", ACCOUNT, "sectionId", SECTION,
                "quantity", 1, "seatIds", List.of("A-1")), null);
        assertEquals(201, reused.getResponse().getStatus());
        assertCounters(0, 3);
        assertEquals(250000 * 3, jdbc.queryForObject("""
                SELECT sum(c.price_minor * allocation_count)::bigint FROM section_capacity c JOIN
                (SELECT event_id, section_id, count(*) allocation_count FROM seat_allocation
                 WHERE event_id=? AND state='HELD' GROUP BY event_id, section_id) a
                ON c.event_id=a.event_id AND c.section_id=a.section_id
                """, Long.class, EVENT));
    }

    @Test
    void invalidAndCrossTypeSelectionsCannotConsumeCapacity() throws Exception {
        MvcResult aliased = acquire("aliased", Map.of("accountId", ACCOUNT, "sectionId", SECTION,
                "quantity", 1, "seatIds", List.of("A-01")), null);
        assertEquals(400, aliased.getResponse().getStatus());
        MvcResult duplicate = acquire("duplicate", Map.of("accountId", ACCOUNT, "sectionId", SECTION,
                "quantity", 2, "seatIds", List.of("A-5", "A-5")), 400);
        assertEquals(400, duplicate.getResponse().getStatus());
        assertCounters(0, 0);
        assertEquals("200", redis.opsForValue().get("inv:cap:" + EVENT + ":" + SECTION));
    }

    private void assertCounters(int sold, int held) {
        List<Integer> actual = jdbc.queryForObject(
                "SELECT sold, held, capacity-sold-held FROM section_capacity WHERE event_id=? AND section_id=?",
                (rs, rowNum) -> List.of(rs.getInt(1), rs.getInt(2), rs.getInt(3)), EVENT, SECTION);
        assertEquals(List.of(sold, held, 200 - sold - held), actual);
    }

    private MvcResult acquire(String key, Object request, Integer expected) throws Exception {
        MvcResult result = http.perform(post("/events/{id}/holds", EVENT).header("Idempotency-Key", key)
                        .header("X-Admission-Token", token()).contentType("application/json").content(json.writeValueAsBytes(request)))
                .andReturn();
        if (expected != null) assertEquals(expected, result.getResponse().getStatus(), result.getResponse().getContentAsString());
        return result;
    }

    private JsonNode body(MvcResult result) throws Exception { return json.readTree(result.getResponse().getContentAsString()); }

    private String token() throws Exception {
        String payload = Base64.getUrlEncoder().withoutPadding().encodeToString(json.writeValueAsBytes(Map.of(
                "band", 1, "event_id", EVENT, "account_id", ACCOUNT,
                "exp", Instant.now().plusSeconds(300).getEpochSecond())));
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec("lifecycle-test-secret".getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        String signature = Base64.getUrlEncoder().withoutPadding().encodeToString(mac.doFinal(payload.getBytes(StandardCharsets.UTF_8)));
        return payload + "." + signature;
    }
}
