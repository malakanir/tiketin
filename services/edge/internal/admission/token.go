// Package admission issues and verifies short-lived HMAC-SHA256 admission
// tokens (ADR-0006). Only edge issues these tokens.
package admission

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

const BandSeconds = 30

var (
	ErrMalformed = errors.New("malformed admission token")
	ErrSignature = errors.New("invalid admission token signature")
	ErrExpired   = errors.New("admission token expired")
)

type Claims struct {
	EventID   string `json:"event_id"`
	AccountID string `json:"account_id"`
	Band      int64  `json:"band"`
	Exp       int64  `json:"exp"`
}

func BandAt(now time.Time) int64 {
	return now.Unix() / BandSeconds
}

func Issue(secret []byte, eventID, accountID string, now time.Time, ttl time.Duration) (string, Claims, error) {
	if len(secret) == 0 {
		return "", Claims{}, errors.New("admission secret is empty")
	}
	if eventID == "" {
		return "", Claims{}, errors.New("eventId is required")
	}
	claims := Claims{
		EventID:   eventID,
		AccountID: accountID,
		Band:      BandAt(now),
		Exp:       now.Add(ttl).Unix(),
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		return "", Claims{}, err
	}
	body := base64.RawURLEncoding.EncodeToString(payload)
	sig := sign(secret, body)
	return body + "." + sig, claims, nil
}

func Verify(secret []byte, token string, now time.Time) (Claims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return Claims{}, ErrMalformed
	}
	expected := sign(secret, parts[0])
	if !hmac.Equal([]byte(expected), []byte(parts[1])) {
		return Claims{}, ErrSignature
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return Claims{}, ErrMalformed
	}
	var claims Claims
	if err := json.Unmarshal(payload, &claims); err != nil {
		return Claims{}, ErrMalformed
	}
	if claims.EventID == "" || claims.Exp == 0 {
		return Claims{}, ErrMalformed
	}
	if now.Unix() >= claims.Exp {
		return Claims{}, ErrExpired
	}
	return claims, nil
}

func sign(secret []byte, body string) string {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(body))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// ParseTTL parses ADMISSION_TOKEN_TTL_SECONDS, defaulting to 300 seconds.
func ParseTTL(raw string) time.Duration {
	if raw == "" {
		return 300 * time.Second
	}
	seconds, err := strconv.Atoi(raw)
	if err != nil || seconds <= 0 {
		panic(fmt.Sprintf("invalid ADMISSION_TOKEN_TTL_SECONDS: %q", raw))
	}
	return time.Duration(seconds) * time.Second
}
