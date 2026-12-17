// Package proxy forwards HTTP requests to an upstream service while keeping
// trace context and the caller's method, query, body and headers.
package proxy

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
)

type Proxy struct {
	BuildURL func(path string, query string) string
	Client   *http.Client
}

var hopByHop = map[string]bool{
	"connection":          true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"te":                  true,
	"trailers":            true,
	"transfer-encoding":   true,
	"upgrade":             true,
	"host":                true,
	"content-length":      true,
}

func New(buildURL func(path, query string) string) *Proxy {
	return &Proxy{
		BuildURL: buildURL,
		Client: &http.Client{
			Timeout: 10 * time.Second,
			// otelhttp starts a client span as a child of the edge server
			// span and injects the W3C traceparent into the upstream request
			// (ADR-0009).
			Transport: otelhttp.NewTransport(http.DefaultTransport),
		},
	}
}

func (p *Proxy) Forward(c *fiber.Ctx, upstreamPath string) error {
	target := p.BuildURL(upstreamPath, string(c.Request().URI().QueryString()))
	ctx, _ := c.Locals("otelCtx").(context.Context)
	if ctx == nil {
		ctx = c.UserContext()
	}
	req, err := http.NewRequestWithContext(ctx, c.Method(), target, bytes.NewReader(c.Body()))
	if err != nil {
		return writeError(c, fiber.StatusBadGateway, "bad_gateway", "could not build upstream request")
	}

	c.Request().Header.VisitAll(func(key, value []byte) {
		name := string(key)
		if hopByHop[strings.ToLower(name)] {
			return
		}
		// traceparent/tracestate are re-injected from the span context by
		// otelhttp; copying the caller's would orphan the client span.
		if strings.EqualFold(name, "traceparent") || strings.EqualFold(name, "tracestate") {
			return
		}
		req.Header.Add(name, string(value))
	})

	res, err := p.Client.Do(req)
	if err != nil {
		return writeError(c, fiber.StatusBadGateway, "bad_gateway", "upstream unavailable")
	}
	defer res.Body.Close()

	body, err := io.ReadAll(res.Body)
	if err != nil {
		return writeError(c, fiber.StatusBadGateway, "bad_gateway", "could not read upstream response")
	}

	for name, values := range res.Header {
		// X-Trace-Id is owned by edge's tracing middleware; the upstream's
		// copy is normally identical, but forwarding it too would duplicate
		// the header on the response.
		if hopByHop[strings.ToLower(name)] || strings.EqualFold(name, "content-length") || strings.EqualFold(name, "x-trace-id") {
			continue
		}
		for _, value := range values {
			c.Response().Header.Add(name, value)
		}
	}
	if traceID, ok := c.Locals("traceId").(string); ok {
		c.Set("X-Trace-Id", traceID)
	}
	c.Status(res.StatusCode)
	return c.Send(body)
}

func writeError(c *fiber.Ctx, status int, code, message string) error {
	traceID, _ := c.Locals("traceId").(string)
	return c.Status(status).JSON(fiber.Map{
		"code":    code,
		"message": message,
		"traceId": traceID,
	})
}
