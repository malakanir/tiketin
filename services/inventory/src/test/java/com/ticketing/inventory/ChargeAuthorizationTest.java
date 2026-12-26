package com.ticketing.inventory;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class ChargeAuthorizationTest {
    @Test
    void requiresTheExactServiceCredential() {
        assertThat(ChargeAuthorization.keyMatches("secret-thirty-two-characters-long", "secret-thirty-two-characters-long")).isTrue();
        assertThat(ChargeAuthorization.keyMatches("secret-thirty-two-characters-long", "wrong")).isFalse();
        assertThat(ChargeAuthorization.keyMatches("secret-thirty-two-characters-long", null)).isFalse();
        assertThat(ChargeAuthorization.keyMatches("secret-thirty-two-characters-long", "")).isFalse();
        assertThat(ChargeAuthorization.keyMatches("", "anything")).isFalse();
    }
}
