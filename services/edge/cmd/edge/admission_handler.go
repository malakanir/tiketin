package main

import (
	"context"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"go.opentelemetry.io/otel/attribute"
	oteltrace "go.opentelemetry.io/otel/trace"

	"github.com/ticketing-engine/edge/internal/admission"
	"github.com/ticketing-engine/edge/internal/buyer"
)

type identityClient interface {
	AuthorizeAdmission(ctx context.Context, authorization string) (string, error)
	Issue(ctx context.Context, accountID string) (string, error)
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

func newAdmissionEndpoint(secret []byte, ttl time.Duration, oidcEnabled bool, identity identityClient, queue queueClient) *admissionEndpoint {
	return &admissionEndpoint{secret: secret, ttl: ttl, oidcEnabled: oidcEnabled, identity: identity, queue: queue}
}

func (h *admissionEndpoint) admit(c *fiber.Ctx) error {
	identity, err := h.identify(c)
	if err != nil || !identity.ok {
		return err
	}
	now := time.Now()
	decision, err := h.queue.Admit(c.UserContext(), identity.eventID, identity.accountID, now)
	if err != nil {
		c.Set("Retry-After", "1")
		return writeError(c, fiber.StatusServiceUnavailable, "admission_queue_unavailable", "admission queue unavailable")
	}
	if !decision.Admitted {
		return writeAdmissionPending(c, identity.eventID, decision)
	}

	paymentToken := ""
	if strings.TrimSpace(c.Get("Authorization")) == "" {
		// Waiting development buyers never reach the synchronous payments
		// bootstrap. OIDC admissions have already supplied a verified bearer.
		paymentToken, err = h.identity.Issue(c.UserContext(), identity.accountID)
		if err != nil {
			return writeError(c, fiber.StatusServiceUnavailable, "identity_unavailable", "buyer identity unavailable")
		}
	}
	token, claims, err := admission.Issue(h.secret, identity.eventID, identity.accountID, now, h.ttl)
	if err != nil {
		return writeError(c, fiber.StatusInternalServerError, "internal_error", "could not issue admission token")
	}
	oteltrace.SpanFromContext(c.UserContext()).SetAttributes(
		attribute.String("event_id", identity.eventID),
		attribute.String("account_id", identity.accountID),
		attribute.Int64("admission.band", claims.Band),
		attribute.Bool("admission.released", true),
	)
	return c.JSON(fiber.Map{
		"token":        token,
		"paymentToken": paymentToken,
		"eventId":      claims.EventID,
		"band":         claims.Band,
		"expiresAt":    time.Unix(claims.Exp, 0).UTC().Format(time.RFC3339),
		"queueStatus":  admissionStatusURL(identity.eventID),
	})
}

func (h *admissionEndpoint) status(c *fiber.Ctx) error {
	identity, err := h.identify(c)
	if err != nil || !identity.ok {
		return err
	}
	decision, err := h.queue.Status(c.UserContext(), identity.eventID, identity.accountID, time.Now())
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
	response := fiber.Map{
		"eventId":     identity.eventID,
		"band":        decision.Band,
		"state":       state,
		"waiting":     decision.Waiting,
		"released":    decision.Released,
		"queueStatus": admissionStatusURL(identity.eventID),
	}
	if decision.Queued && !decision.Admitted {
		setRetryAfter(c, decision.RetryAfter)
		response["retryAfter"] = retrySeconds(decision.RetryAfter)
	}
	return c.JSON(response)
}

type identifiedAdmission struct {
	eventID   string
	accountID string
	ok        bool
}

// identify verifies external identity before selecting a queue key in OIDC
// mode. Development X-Account-Id remains only the explicit local bootstrap;
// it is never accepted as production authentication.
func (h *admissionEndpoint) identify(c *fiber.Ctx) (identifiedAdmission, error) {
	eventID := c.Query("eventId")
	if eventID == "" {
		eventID = c.Query("event_id")
	}
	if eventID == "" {
		return identifiedAdmission{}, writeError(c, fiber.StatusBadRequest, "bad_request", "eventId query parameter is required")
	}
	accountID := c.Get("X-Account-Id")
	if accountID == "" {
		accountID = c.Query("accountId")
	}
	if accountID == "" {
		accountID = "anonymous"
	}
	if authorization := c.Get("Authorization"); strings.TrimSpace(authorization) != "" {
		verifiedAccount, err := h.identity.AuthorizeAdmission(c.UserContext(), authorization)
		if err != nil {
			var rejected *buyer.IdentityRejected
			if errors.As(err, &rejected) {
				return identifiedAdmission{}, writeError(c, rejected.Status, "buyer_authentication_required", "valid buyer bearer token required")
			}
			return identifiedAdmission{}, writeError(c, fiber.StatusServiceUnavailable, "identity_unavailable", "buyer identity unavailable")
		}
		return identifiedAdmission{eventID: eventID, accountID: verifiedAccount, ok: true}, nil
	}
	if h.oidcEnabled {
		return identifiedAdmission{}, writeError(c, fiber.StatusUnauthorized, "buyer_authentication_required", "valid buyer bearer token required")
	}
	return identifiedAdmission{eventID: eventID, accountID: accountID, ok: true}, nil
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
