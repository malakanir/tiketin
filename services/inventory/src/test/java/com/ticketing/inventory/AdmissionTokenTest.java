package com.ticketing.inventory;

import org.junit.jupiter.api.Test;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;

import static org.junit.jupiter.api.Assertions.*;

class AdmissionTokenTest {
    private static String token(String secret, String payload, String signature) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        byte[] sig = mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));
        return payload + "." + Base64.getUrlEncoder().withoutPadding().encodeToString(sig);
    }

    private static String payload() {
        String json = "{\"event_id\":\"evt-1\",\"account_id\":\"acc-1\",\"band\":1,\"exp\":2000000000}";
        return Base64.getUrlEncoder().withoutPadding().encodeToString(json.getBytes(StandardCharsets.UTF_8));
    }

    @Test
    void acceptsValidToken() throws Exception {
        String p = payload();
        AdmissionToken.Claims claims = AdmissionToken.verify("s3cret", token("s3cret", p, ""), Instant.ofEpochSecond(1_700_000_000));
        assertNotNull(claims);
        assertEquals("evt-1", claims.eventId());
        assertEquals("acc-1", claims.accountId());
    }

    @Test
    void rejectsWrongSecretAndExpired() throws Exception {
        String p = payload();
        String t = token("s3cret", p, "");
        assertNull(AdmissionToken.verify("other", t, Instant.ofEpochSecond(1_700_000_000)));
        assertNull(AdmissionToken.verify("s3cret", t, Instant.ofEpochSecond(2_000_000_000)));
        assertNull(AdmissionToken.verify("s3cret", null, Instant.ofEpochSecond(1_700_000_000)));
    }
}
