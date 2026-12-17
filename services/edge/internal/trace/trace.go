// Package trace handles W3C trace context propagation (ADR-0009).
package trace

import (
	"crypto/rand"
	"encoding/hex"
	"strings"
)

// ParseTraceparent returns the 32-hex trace id from a valid traceparent.
func ParseTraceparent(value string) string {
	parts := strings.Split(strings.TrimSpace(value), "-")
	if len(parts) != 4 || parts[0] != "00" {
		return ""
	}
	traceID := strings.ToLower(parts[1])
	if len(traceID) != 32 || isZero(traceID) || !isHex(traceID) {
		return ""
	}
	if len(parts[2]) != 16 || !isHex(parts[2]) || isZero(parts[2]) {
		return ""
	}
	return traceID
}

// Ensure returns a trace id and a valid traceparent. An incoming valid
// traceparent is reused unchanged so the browser's trace stays intact.
func Ensure(incoming string) (traceID, traceparent string) {
	if traceID = ParseTraceparent(incoming); traceID != "" {
		return traceID, incoming
	}
	traceID = randomHex(16)
	return traceID, "00-" + traceID + "-" + randomHex(8) + "-01"
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func isZero(s string) bool {
	for _, c := range s {
		if c != '0' {
			return false
		}
	}
	return true
}

func isHex(s string) bool {
	for _, c := range s {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}
