package com.ticketing.inventory;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/** Authentication for the payments-to-inventory ownership lookup (ADR-0012). */
final class ChargeAuthorization {
    private ChargeAuthorization() {}

    static boolean keyMatches(String expected, String supplied) {
        if (expected == null || expected.isEmpty() || supplied == null || supplied.isEmpty()) return false;
        return MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8), supplied.getBytes(StandardCharsets.UTF_8));
    }
}
