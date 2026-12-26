package main

import (
	"errors"
	"net/url"
	"strconv"
	"time"

	"github.com/gofiber/fiber/v2"
	"go.opentelemetry.io/otel/attribute"
	oteltrace "go.opentelemetry.io/otel/trace"

	"github.com/ticketing-engine/edge/internal/admission"
	"github.com/ticketing-engine/edge/internal/buyer"
)

type admissionIdentity interface {
	AuthorizeAdmission(ctx fiber.Context, authorization string) (string, error)
}

// buyerIdentity adapts the payment client without weakening its production
// authentication contract. The small surface also lets ingress tests observe
// exactly how many development bootstrap calls escape the queue.
type buyerIdentity struct{ tokens *buyer.Issuer }

func (i buyerIdentity) authorize(c *fiber.Ctx) (string, error) {
	return i.tokens.AuthorizeAdmission(c.UserContext(), c.Get("Authorization"))
}

func (i buyerIdentity) issue(c *fiber.Ctx, accountID string) (string, error) {
	return i.tokens.Issue(c.UserContext(), accountID)
}

type identityClient interface {
	authorize(c *fiber.Ctx) (string, error)
	issue(c *fiber.Ctx, accountID string) (string, error)
}

type queueClient interface {
	Admit(ctx context.Context, eventID, accountID string, now time.Time) (admission.QueueDecision, error)
	Status(ctx context.Context, eventID, accountID string, now time.Time) (admission.QueueDecision, error)
}

type admissionEndpoint struct {
	secret      []byte
	ttl         time.Duration
	oidcEnabled bool
	identity    identityClient
	queue       queueClient
}

func newAdmissionEndpoint(secret []byte, ttl time.Duration, oidcEnabled bool, tokens *buyer.Issuer, queue queueClient) *admissionEndpoint {
	return &admissionEndpoint{
		secret: secret, ttl: ttl, oidcEnabled: oidcEnabled,
		identity: buyerIdentity{tokens: tokens}, queue: queue,
	}
}

func (h *admissionEndpoint) admit(c *fiber.Ctx) error {
	eventID, accountID, ok := h.requestIdentity(c)
	if !ok {
		return nil
	}
	decision, err := h.queue.Admit(c.UserContext(), eventID, accountID, time.Now())
	if err != nil {
		c.Set("Retry-After", "1")
		return writeError(c, fiber.StatusServiceUnavailable, "admission_queue_unavailable", "admission queue unavailable")
	}
	if !decision.Admitted {
		return writeAdmissionPending(c, eventID, decision)
	}

	paymentToken := ""
	if c.Get("Authorization") == "" {
		// Only released development identities pay the synchronous payments
		// bootstrap cost. OIDC reaches this point with a verified bearer token.
		paymentToken, err = h.identity.issue(c, accountID)
		if err != nil {
			return writeError(c, fiber.StatusServiceUnavailable, "identity_unavailable", "buyer identity unavailable")
		}
	}
	token, claims, err := admission.Issue(h.secret, eventID, accountID, time.Now(), h.ttl)
	if err != nil {
		return writeError(c, fiber.StatusInternalServerError, "internal_error", "could not issue admission token")
	}
	oteltrace.SpanFromContext(c.UserContext()).SetAttributes(
		attribute.String("event_id", eventID),
		attribute.String("account_id", accountID),
		attribute.Int64("admission.band", claims.Band),
		attribute.Bool("admission.released", true),
	)
	return c.JSON(fiber.Map{
		"token":        token,
		"paymentToken": paymentToken,
		"eventId":      claims.EventID,
		"band":         claims.Band,
		"expiresAt":    time.Unix(claims.Exp, 0).UTC().Format(time.RFC3339),
		"queueStatus":  admissionStatusURL(eventID),
	})
}

func (h *admissionEndpoint) status(c *fiber.Ctx) error {
	eventID, accountID, ok := h.requestIdentity(c)
	if !ok {
		return nil
	}
	decision, err := h.queue.Status(c.UserContext(), eventID, accountID, time.Now())
	if err != nil {
		c.Set("Retry-After", "1")
		return writeError(c, fiber.StatusServiceUnavailable, "admission_queue_unavailable", "admission queue unavailable")
	}
	state := "waiting"
	if !decision.Queued {
		state = "not_queued"
	} else if decision.Admitted {
		state = "admitted"
	}
	if decision.Queued && !decision.Admitted {
		setRetryAfter(c, decision.RetryAfter)
	}
	return c.JSON(fiber.Map{
		"eventId":      eventID,
		"band":         decision.Band,
		"state":        state,
		"waiting":      decision.Waiting,
		"released":     decision.Released,
		"retryAfter":   retrySeconds(decision.RetryAfter),
		"queueStatus":  admissionStatusURL(eventID),
	})
}

// requestIdentity validates external identity before a queue key can be used in
// OIDC mode. Development X-Account-Id remains an explicitly local bootstrap,
// not an authentication substitute in production.
func (h *admissionEndpoint) requestIdentity(c *fiber.Ctx) (string, string, bool) {
	eventID := c.Query("eventId")
	if eventID == "" {
		eventID = c.Query("event_id")
	}
	if eventID == "" {
		return "", "", writeIdentityResponse(c, writeError(c, fiber.StatusBadRequest, "bad_request", "eventId query parameter is required"))
	}
	accountID := c.Get("X-Account-Id")
	if accountID == "" {
		accountID = c.Query("accountId")
	}
	if accountID == "" {
		accountID = "anonymous"
	}
	if c.Get("Authorization") != "" {
		verifiedAccount, err := h.identity.authorize(c)
		if err != nil {
			var rejected *buyer.IdentityRejected
			if errors.As(err, &rejected) {
				return "", "", writeIdentityResponse(c, writeError(c, rejected.Status, "buyer_authentication_required", "valid buyer bearer token required"))
			}
			return "", "", writeIdentityResponse(c, writeError(c, fiber.StatusServiceUnavailable, "identity_unavailable", "buyer identity unavailable"))
		}
		return eventID, verifiedAccount, true
	}
	if h.oidcEnabled {
		return "", "", writeIdentityResponse(c, writeError(c, fiber.StatusUnauthorized, "buyer_authentication_required", "valid buyer bearer token required"))
	}
	return eventID, accountID, true
}

func writeIdentityResponse(c *fiber.Ctx, err error) bool {
	return err == nil
}

func writeAdmissionPending(c *fiber.Ctx, eventID string, decision admission.QueueDecision) error {
	setRetryAfter(c, decision.RetryAfter)
	oteltrace.SpanFromContext(c.UserContext()).SetAttributes(attribute.Int64("admission.band", decision.Band))
	return c.Status(fiber.StatusTooManyRequests).JSON(fiber.Map{
		"code":        "admission_pending",
		"message":     "buyer is waiting for the next staged release",
		"traceId":     c.Locals("traceId"),
		"eventId":     eventID,
		"band":        decision.Band,
		"retryAfter":  retrySeconds(decision.RetryAfter),
		"queueStatus": admissionStatusURL(eventID),
	})
}

func setRetryAfter(c *fiber.Ctx, delay time.Duration) {
	c.Set("Retry-After", strconv.Itoa(retrySeconds(delay)))
}

func retrySeconds(delay time.Duration) int {
	seconds := int((delay + time.Second - 1) / time.Second)
	if seconds < 1 {
		return 1
	}
	return seconds
}

func admissionStatusURL(eventID string) string {
	return "/admission/status?eventId=" + url.QueryEscape(eventID)
}
