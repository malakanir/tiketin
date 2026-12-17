package com.ticketing.inventory;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.Arrays;
import java.util.Base64;

/** Verifies HMAC-SHA256 admission tokens issued by edge (ADR-0006). */
public final class AdmissionToken {
    private static final Base64.Decoder B64 = Base64.getUrlDecoder();
    private static final ObjectMapper JSON = new ObjectMapper();

    public record Claims(String eventId, String accountId, long band, long exp) {}

    private AdmissionToken() {}

    public static Claims verify(String secret, String token, Instant now) {
        if (secret == null || secret.isEmpty() || token == null || token.isBlank()) {
            return null;
        }
        String[] parts = token.split("\\.");
        if (parts.length != 2 || parts[0].isEmpty() || parts[1].isEmpty()) {
            return null;
        }
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            byte[] expected = mac.doFinal(parts[0].getBytes(StandardCharsets.UTF_8));
            byte[] actual = B64.decode(parts[1]);
            if (!MessageDigest.isEqual(expected, actual)) {
                return null;
            }
            JsonNode node = JSON.readTree(B64.decode(parts[0]));
            String eventId = node.path("event_id").asText("");
            String accountId = node.path("account_id").asText("");
            long band = node.path("band").asLong(-1);
            long exp = node.path("exp").asLong(0);
            if (eventId.isEmpty() || exp == 0 || now.getEpochSecond() >= exp) {
                return null;
            }
            return new Claims(eventId, accountId, band, exp);
        } catch (Exception e) {
            return null;
        }
    }

    static String sha256(String value) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return java.util.HexFormat.of().formatHex(md.digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    static String safe(String value) {
        return value == null ? "" : value;
    }

    static String requestHash(String... fields) {
        String[] copy = Arrays.copyOf(fields, fields.length);
        for (int i = 0; i < copy.length; i++) copy[i] = safe(copy[i]);
        return sha256(String.join("\u0000", copy));
    }
}
