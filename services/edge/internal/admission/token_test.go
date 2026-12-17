package admission

import (
	"errors"
	"testing"
	"time"
)

func TestIssueVerifyRoundTrip(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	secret := []byte("test-secret")
	token, issued, err := Issue(secret, "evt-1", "acc-1", now, 300*time.Second)
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	claims, err := Verify(secret, token, now.Add(time.Second))
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if claims != issued {
		t.Fatalf("claims = %+v, want %+v", claims, issued)
	}
	if claims.Band != BandAt(now) {
		t.Fatalf("band = %d, want %d", claims.Band, BandAt(now))
	}
}

func TestVerifyRejectsTamperExpiryWrongSecret(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	secret := []byte("test-secret")
	token, _, err := Issue(secret, "evt-1", "acc-1", now, 300*time.Second)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := Verify(secret, token+"x", now); !errors.Is(err, ErrSignature) && !errors.Is(err, ErrMalformed) {
		t.Fatalf("tampered token: err = %v, want signature/malformed", err)
	}
	if _, err := Verify([]byte("other-secret"), token, now); !errors.Is(err, ErrSignature) {
		t.Fatalf("wrong secret: err = %v, want ErrSignature", err)
	}
	if _, err := Verify(secret, token, now.Add(301*time.Second)); !errors.Is(err, ErrExpired) {
		t.Fatalf("expired: err = %v, want ErrExpired", err)
	}
}

func TestIssueRequiresEventID(t *testing.T) {
	if _, _, err := Issue([]byte("s"), "", "acc-1", time.Now(), time.Second); err == nil {
		t.Fatal("expected error for empty eventId")
	}
}
