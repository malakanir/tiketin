package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gofiber/contrib/websocket"
	"github.com/gofiber/fiber/v2"
	"github.com/gofiber/fiber/v2/middleware/logger"
	"github.com/gofiber/fiber/v2/middleware/recover"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	oteltrace "go.opentelemetry.io/otel/trace"

	"github.com/ticketing-engine/edge/internal/admission"
	"github.com/ticketing-engine/edge/internal/anomaly"
	"github.com/ticketing-engine/edge/internal/availability"
	"github.com/ticketing-engine/edge/internal/buyer"
	"github.com/ticketing-engine/edge/internal/proxy"
	"github.com/ticketing-engine/edge/internal/ratelimit"
	"github.com/ticketing-engine/edge/internal/telemetry"
	"github.com/ticketing-engine/edge/internal/trace"
)

func main() {
	shutdown, err := telemetry.Setup(context.Background(), "edge", os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT"))
	if err != nil {
		log.Fatalf("telemetry: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = shutdown(ctx)
	}()

	listen := env("EDGE_ADDR", ":8000")
	secret := []byte(env("ADMISSION_TOKEN_SECRET", "dev-only-change-me"))
	ttl := admission.ParseTTL(os.Getenv("ADMISSION_TOKEN_TTL_SECONDS"))
	catalogURL := strings.TrimRight(env("CATALOG_URL", "http://localhost:8001"), "/")
	inventoryURL := strings.TrimRight(env("INVENTORY_URL", "http://localhost:8002"), "/")
	paymentsURL := strings.TrimRight(env("PAYMENTS_URL", "http://localhost:8003"), "/")
	securityEvents := anomaly.New(paymentsURL+"/internal/security/events", env("SECURITY_EVENT_KEY", "dev-security-event-key"))
	oidcEnabled := strings.EqualFold(
		strings.TrimSpace(env("PAYMENTS_IDENTITY_MODE", "development")),
		"oidc",
	)
	buyerTokens := buyer.New(
		paymentsURL+"/internal/buyer-token",
		env("PAYMENTS_ADMIN_KEY", "dev-admin-key"),
		!oidcEnabled && os.Getenv("DEV_BUYER_IDENTITY_ENABLED") == "1",
	)
	defer securityEvents.Close()
	redisURL := env("REDIS_URL", "redis://localhost:6379")
	rateLimit, err := strconv.ParseInt(env("EDGE_RATE_LIMIT_PER_SECOND", "1"), 10, 64)
	if err != nil || rateLimit < 1 {
		log.Fatalf("invalid EDGE_RATE_LIMIT_PER_SECOND: %q", os.Getenv("EDGE_RATE_LIMIT_PER_SECOND"))
	}
	limiter, err := ratelimit.New(redisURL, rateLimit, time.Second)
	if err != nil {
		log.Fatalf("rate limiter: %v", err)
	}
	defer limiter.Close()

	pollMs, err := strconv.ParseInt(env("AVAILABILITY_POLL_MS", "2000"), 10, 64)
	if err != nil || pollMs < 10 {
		log.Fatalf("invalid AVAILABILITY_POLL_MS: %q", os.Getenv("AVAILABILITY_POLL_MS"))
	}
	hub := availability.NewHub(inventoryURL, time.Duration(pollMs)*time.Millisecond)

	app := fiber.New(fiber.Config{
		AppName:               "edge",
		DisableStartupMessage: true,
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			code := fiber.StatusInternalServerError
			if e, ok := err.(*fiber.Error); ok {
				code = e.Code
			}
			traceID, _ := c.Locals("traceId").(string)
			return c.Status(code).JSON(fiber.Map{
				"code":    "internal_error",
				"message": "unexpected edge error",
				"traceId": traceID,
			})
		},
	})

	app.Use(recover.New())
	app.Use(logger.New(logger.Config{Format: `{"service":"edge","level":"info","trace_id":"${locals:traceId}","method":"${method}","path":"${path}","status":${status},"latency_ms":${latency}}` + "\n"}))
	tracer := otel.Tracer("github.com/ticketing-engine/edge")
	app.Use(func(c *fiber.Ctx) error {
		path := c.Path()
		// Health probes and long-lived WebSocket connections do not get spans
		// (a WS span would stay open for the whole connection). They still get
		// a trace id for logs and X-Trace-Id.
		if path == "/health/live" || path == "/health/ready" || strings.HasPrefix(path, "/ws/") {
			traceID, _ := trace.Ensure(c.Get("traceparent"))
			c.Locals("traceId", traceID)
			c.Set("X-Trace-Id", traceID)
			return c.Next()
		}

		ctx := otel.GetTextMapPropagator().Extract(c.UserContext(), headerCarrier{c})
		ctx, span := tracer.Start(ctx, c.Method()+" "+routeName(c),
			oteltrace.WithSpanKind(oteltrace.SpanKindServer),
			oteltrace.WithAttributes(
				attribute.String("http.request.method", c.Method()),
				attribute.String("url.path", path),
			),
		)
		defer span.End()

		traceID := span.SpanContext().TraceID().String()
		c.Locals("traceId", traceID)
		c.Locals("otelCtx", ctx)
		c.SetUserContext(ctx)
		c.Set("X-Trace-Id", traceID)

		requestStarted := time.Now()
		err := c.Next()
		status := c.Response().StatusCode()
		telemetry.RecordRequest(c.UserContext(), c.Method(), routeName(c), status, time.Since(requestStarted).Seconds())
		span.SetAttributes(attribute.Int("http.response.status_code", status))
		if err != nil {
			span.RecordError(err)
			span.SetStatus(codes.Error, err.Error())
		} else if status >= 500 {
			span.SetStatus(codes.Error, "server error")
		}
		return err
	})

	app.Get("/health/live", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{"status": "ok", "service": "edge"})
	})
	app.Get("/health/ready", func(c *fiber.Ctx) error {
		if err := limiter.Ping(c.UserContext()); err != nil {
			return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{"status": "unavailable", "redis": "down", "service": "edge"})
		}
		return c.JSON(fiber.Map{"status": "ok", "service": "edge"})
	})

	admissionHandler := func(c *fiber.Ctx) error {
		eventID := c.Query("eventId")
		if eventID == "" {
			eventID = c.Query("event_id")
		}
		if eventID == "" {
			return writeError(c, fiber.StatusBadRequest, "bad_request", "eventId query parameter is required")
		}
		accountID := c.Get("X-Account-Id")
		if accountID == "" {
			accountID = c.Query("accountId")
		}
		if accountID == "" {
			accountID = "anonymous"
		}
		paymentToken := ""
		if authorization := c.Get("Authorization"); strings.TrimSpace(authorization) != "" {
			verifiedAccount, identityErr := buyerTokens.AuthorizeAdmission(c.UserContext(), authorization)
			if identityErr != nil {
				var rejected *buyer.IdentityRejected
				if errors.As(identityErr, &rejected) {
					return writeError(c, rejected.Status, "buyer_authentication_required", "valid buyer bearer token required")
				}
				return writeError(c, fiber.StatusServiceUnavailable, "identity_unavailable", "buyer identity unavailable")
			}
			// The canonical subject came from payments, not an admitted X-Account-Id.
			accountID = verifiedAccount
		} else {
			// OIDC never falls back to the development identity bootstrap,
			// including when its old development flag is left enabled.
			if oidcEnabled {
				return writeError(c, fiber.StatusUnauthorized, "buyer_authentication_required", "valid buyer bearer token required")
			}
			var buyerErr error
			paymentToken, buyerErr = buyerTokens.Issue(c.UserContext(), accountID)
			if buyerErr != nil {
				return writeError(c, fiber.StatusServiceUnavailable, "identity_unavailable", "buyer identity unavailable")
			}
		}
		token, claims, err := admission.Issue(secret, eventID, accountID, time.Now(), ttl)
		if err != nil {
			return writeError(c, fiber.StatusInternalServerError, "internal_error", "could not issue admission token")
		}
		oteltrace.SpanFromContext(c.UserContext()).SetAttributes(
			attribute.String("event_id", eventID),
			attribute.String("account_id", accountID),
			attribute.Int64("admission.band", claims.Band),
		)
		return c.JSON(fiber.Map{
			"token":        token,
			"paymentToken": paymentToken,
			"eventId":      claims.EventID,
			"band":         claims.Band,
			"expiresAt":    time.Unix(claims.Exp, 0).UTC().Format(time.RFC3339),
		})
	}
	app.Get("/admission", admissionHandler)
	app.Post("/admission", admissionHandler)

	// WebSocket availability: the edge polls inventory once per event and
	// broadcasts each snapshot to every subscriber of that event (ADR-0001).
	app.Use("/ws/availability", func(c *fiber.Ctx) error {
		if websocket.IsWebSocketUpgrade(c) {
			return c.Next()
		}
		return fiber.ErrUpgradeRequired
	})
	app.Get("/ws/availability", websocket.New(func(c *websocket.Conn) {
		eventID := c.Query("eventId")
		if eventID == "" {
			eventID = c.Query("event_id")
		}
		if eventID == "" {
			writeWSClose(c, websocket.ClosePolicyViolation, "eventId query parameter is required")
			return
		}
		last, updates, cancel := hub.Subscribe(eventID)
		defer cancel()

		// A reader goroutine is the only way to notice a client disconnect
		// while we are blocked waiting for the next snapshot to broadcast.
		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				if _, _, err := c.ReadMessage(); err != nil {
					return
				}
			}
		}()

		if len(last) > 0 {
			if err := writeSnapshot(c, last); err != nil {
				return
			}
		}
		for {
			select {
			case <-done:
				return
			case snapshot := <-updates:
				if err := writeSnapshot(c, snapshot); err != nil {
					return
				}
			}
		}
	}))

	catalogProxy := proxy.New(func(path, query string) string {
		url := catalogURL + path
		if query != "" {
			url += "?" + query
		}
		return url
	})

	app.All("/catalog", func(c *fiber.Ctx) error {
		return catalogProxy.Forward(c, "/")
	})
	app.All("/catalog/*", func(c *fiber.Ctx) error {
		upstream := "/" + strings.TrimPrefix(c.Params("*"), "/")
		err := catalogProxy.Forward(c, upstream)
		resourceID := strings.TrimPrefix(upstream, "/events/")
		if err == nil && c.Method() == http.MethodGet && c.Response().StatusCode() == fiber.StatusNotFound &&
			resourceID != upstream && uuidSegment.MatchString(resourceID) && c.Get("X-Account-Id") != "" {
			securityEvents.Observe(anomaly.Event{
				AccountID:  c.Get("X-Account-Id"),
				Type:       "unpublished_read",
				ResourceID: resourceID,
				ObservedAt: time.Now().UTC(),
			})
		}
		return err
	})

	// Admin endpoints are dev-only and not part of the public surface: never
	// proxy them through the edge (load tests seed inventory on :8002 directly).
	app.All("/inventory/admin/*", func(c *fiber.Ctx) error {
		return writeError(c, fiber.StatusNotFound, "not_found", "unknown route")
	})
	app.All("/inventory/internal/*", func(c *fiber.Ctx) error {
		return writeError(c, fiber.StatusNotFound, "not_found", "unknown route")
	})

	inventoryProxy := proxy.New(func(path, query string) string {
		url := inventoryURL + path
		if query != "" {
			url += "?" + query
		}
		return url
	})
	// Hold acquisition requires a valid admission token (ADR-0006). Edge
	// verifies it before rate limiting or proxying so unauthenticated traffic
	// never reaches inventory; inventory verifies it again as defence in depth.
	// Rate limiting is keyed by the account bound into the token (ADR-0007).
	app.Post("/inventory/events/:eventId/holds", func(c *fiber.Ctx) error {
		var body struct {
			AccountID string `json:"accountId"`
		}
		_ = json.Unmarshal(c.Body(), &body)
		statedAccount := c.Get("X-Account-Id")
		if statedAccount == "" {
			statedAccount = body.AccountID
		}
		claims, err := admission.Authorize(secret, c.Get("X-Admission-Token"), c.Params("eventId"), statedAccount, time.Now())
		if err != nil {
			c.Set("Retry-After", "1")
			return writeError(c, fiber.StatusTooManyRequests, "admission_required", "valid admission token required")
		}
		oteltrace.SpanFromContext(c.UserContext()).SetAttributes(
			attribute.String("event_id", c.Params("eventId")),
			attribute.String("account_id", claims.AccountID),
		)
		allowed, err := limiter.Allow(c.UserContext(), c.Params("eventId"), claims.AccountID, c.Get("X-Payment-Instrument"))
		if err != nil {
			return writeError(c, fiber.StatusServiceUnavailable, "rate_limiter_unavailable", "rate limiter unavailable")
		}
		if !allowed {
			c.Set("Retry-After", "1")
			return c.Status(fiber.StatusTooManyRequests).JSON(fiber.Map{
				"code":    "rate_limited",
				"message": "too many hold requests for this account",
				"traceId": c.Locals("traceId"),
			})
		}
		return inventoryProxy.Forward(c, "/events/"+c.Params("eventId")+"/holds")
	})
	app.All("/inventory", func(c *fiber.Ctx) error {
		return inventoryProxy.Forward(c, "/")
	})
	app.All("/inventory/*", func(c *fiber.Ctx) error {
		if c.Get("Authorization") != "" {
			c.Request().Header.Set("Authorization", c.Get("Authorization"))
		}
		return inventoryProxy.Forward(c, "/"+strings.TrimPrefix(c.Params("*"), "/"))
	})

	paymentsProxy := proxy.New(func(path, query string) string {
		url := paymentsURL + path
		if query != "" {
			url += "?" + query
		}
		return url
	})
	app.All("/payments", func(c *fiber.Ctx) error {
		return paymentsProxy.Forward(c, "/")
	})
	app.All("/payments/*", func(c *fiber.Ctx) error {
		return paymentsProxy.Forward(c, "/"+strings.TrimPrefix(c.Params("*"), "/"))
	})

	if err := app.Listen(listen); err != nil {
		log.Fatalf("edge listen %s: %v", listen, err)
	}
}

type headerCarrier struct{ c *fiber.Ctx }

func (h headerCarrier) Get(key string) string { return h.c.Get(key) }
func (h headerCarrier) Set(key, value string) { h.c.Request().Header.Set(key, value) }
func (h headerCarrier) Keys() []string        { return []string{"traceparent", "tracestate"} }

var uuidSegment = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// routeName returns the matched route pattern when Fiber exposes it, and a
// normalised path with identifiers replaced otherwise, so span names stay
// low-cardinality (ADR-0009).
func routeName(c *fiber.Ctx) string {
	if r := c.Route(); r != nil && r.Path != "" && r.Path != "/" {
		return r.Path
	}
	segments := strings.Split(c.Path(), "/")
	for i, s := range segments {
		if uuidSegment.MatchString(s) {
			segments[i] = ":id"
			continue
		}
		if i > 0 && (segments[i-1] == "events" || segments[i-1] == "holds") {
			segments[i] = ":id"
		}
	}
	return strings.Join(segments, "/")
}

func writeSnapshot(c *websocket.Conn, snapshot []byte) error {
	_ = c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return c.WriteMessage(websocket.TextMessage, snapshot)
}

func writeWSClose(c *websocket.Conn, code int, reason string) {
	_ = c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	_ = c.Close()
}

func writeError(c *fiber.Ctx, status int, code, message string) error {
	traceID, _ := c.Locals("traceId").(string)
	return c.Status(status).JSON(fiber.Map{
		"code":    code,
		"message": message,
		"traceId": traceID,
	})
}

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
