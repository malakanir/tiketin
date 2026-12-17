package admission

import (
	"errors"
	"time"
)

var (
	ErrEventMismatch   = errors.New("admission token is for another event")
	ErrAccountMismatch = errors.New("admission token belongs to another account")
)

// Authorize gates hold acquisition (ADR-0006): the token must verify, be
// bound to the event in the path, and — when the caller states an account id —
// bound to that account too. An empty accountID skips the account binding so
// inventory can still authorise the token on its own.
func Authorize(secret []byte, token, eventID, accountID string, now time.Time) (Claims, error) {
	claims, err := Verify(secret, token, now)
	if err != nil {
		return Claims{}, err
	}
	if claims.EventID != eventID {
		return Claims{}, ErrEventMismatch
	}
	if accountID != "" && claims.AccountID != accountID {
		return Claims{}, ErrAccountMismatch
	}
	return claims, nil
}
