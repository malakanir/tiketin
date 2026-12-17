package admission

import (
	"errors"
	"testing"
	"time"
)

func TestAuthorizeAcceptsMatchingEventAndAccount(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	secret := []byte("test-secret")
	token, issued, err := Issue(secret, "evt-1", "acc-1", now, 300*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	claims, err := Authorize(secret, token, "evt-1", "acc-1", now.Add(time.Second))
	if err != nil {
		t.Fatalf("authorize: %v", err)
	}
	if claims != issued {
		t.Fatalf("claims = %+v, want %+v", claims, issued)
	}
	// No stated account: the event binding alone is enough.
	if _, err := Authorize(secret, token, "evt-1", "", now.Add(time.Second)); err != nil {
		t.Fatalf("authorize without account: %v", err)
	}
}

func TestAuthorizeRejectsWrongEventAccountSecretAndExpiry(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	secret := []byte("test-secret")
	token, _, err := Issue(secret, "evt-1", "acc-1", now, 300*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name    string
		secret  []byte
		token   string
		eventID string
		account string
		at      time.Time
		want    error
	}{
		{"wrong event", secret, token, "evt-2", "acc-1", now, ErrEventMismatch},
		{"wrong account", secret, token, "evt-1", "acc-2", now, ErrAccountMismatch},
		{"wrong secret", []byte("other"), token, "evt-1", "acc-1", now, ErrSignature},
		{"expired", secret, token, "evt-1", "acc-1", now.Add(300 * time.Second), ErrExpired},
		{"garbage", secret, "not-a-token", "evt-1", "acc-1", now, ErrMalformed},
		{"empty", secret, "", "evt-1", "acc-1", now, ErrMalformed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Authorize(tc.secret, tc.token, tc.eventID, tc.account, tc.at)
			if !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
		})
	}
}
