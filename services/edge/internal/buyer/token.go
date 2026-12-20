package buyer

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"time"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel/propagation"
)

// Issuer delegates the explicitly development-only account bootstrap to
// payments. Buyer's self-selected local identity is not OIDC or proof of login.
type Issuer struct {
	url, key string
	enabled  bool
	client   http.Client
}

func New(url, key string, enabled bool) *Issuer {
	jar, _ := cookiejar.New(nil)
	return &Issuer{url: url, key: key, enabled: enabled, client: http.Client{
		Timeout: 5 * time.Second,
		Transport: otelhttp.NewTransport(http.DefaultTransport,
			otelhttp.WithPropagators(propagation.NewCompositeTextMapPropagator(propagation.TraceContext{}, propagation.Baggage{}))),
		Jar: jar,
	}}
}

func (i *Issuer) Issue(ctx context.Context, accountID string) (string, error) {
	if !i.enabled {
		return "", nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, i.url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("X-Account-Id", accountID)
	req.Header.Set("X-Security-Event-Key", i.key)
	resp, err := i.client.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _, _ = io.Copy(io.Discard, resp.Body); _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("buyer token: status %d", resp.StatusCode)
	}
	var result struct {
		AccessToken string `json:"accessToken"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16*1024)).Decode(&result); err != nil || result.AccessToken == "" {
		return "", fmt.Errorf("buyer token: invalid response")
	}
	return result.AccessToken, nil
}
