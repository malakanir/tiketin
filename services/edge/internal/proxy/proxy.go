// Package proxy forwards HTTP requests to an upstream service while keeping
// trace context and the caller's method, query, body and headers.
package proxy

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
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
		},
	}
}

func (p *Proxy) Forward(c *fiber.Ctx, upstreamPath string) error {
	target := p.BuildURL(upstreamPath, string(c.Request().URI().QueryString()))
	req, err := http.NewRequestWithContext(c.UserContext(), c.Method(), target, bytes.NewReader(c.Body()))
	if err != nil {
		return writeError(c, fiber.StatusBadGateway, "bad_gateway", "could not build upstream request")
	}

	c.Request().Header.VisitAll(func(key, value []byte) {
		name := string(key)
		if hopByHop[strings.ToLower(name)] {
			return
		}
		req.Header.Add(name, string(value))
	})
	if tp := c.Locals("traceparent"); tp != nil {
		req.Header.Set("traceparent", tp.(string))
	}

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
		if hopByHop[strings.ToLower(name)] || strings.EqualFold(name, "content-length") {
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
