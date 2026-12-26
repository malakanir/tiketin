package telemetry

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type otlpRequest struct {
	path        string
	contentType string
	body        []byte
}

// This is an in-process OTLP/HTTP receiver, not evidence of a deployed collector.
func TestSetupExportsREDMetricsOverOTLPHTTP(t *testing.T) {
	var mu sync.Mutex
	var received []otlpRequest
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read OTLP request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		received = append(received, otlpRequest{r.URL.Path, r.Header.Get("Content-Type"), body})
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer receiver.Close()

	ctx := context.Background()
	shutdown, err := Setup(ctx, "edge-test", receiver.URL)
	if err != nil {
		t.Fatalf("set up telemetry: %v", err)
	}
	RecordRequest(ctx, http.MethodGet, "/catalog/events/:id", http.StatusOK, 0.015)
	RecordRequest(ctx, http.MethodPost, "/inventory/events/:eventId/holds", http.StatusConflict, 0.025)
	RecordRequest(ctx, http.MethodPost, "/inventory/holds/:holdId/confirm", http.StatusInternalServerError, 0.05)
	shutdownCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := shutdown(shutdownCtx); err != nil {
		t.Fatalf("flush telemetry: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(received) == 0 {
		t.Fatal("no OTLP requests received")
	}
	var metricPayload []byte
	for _, request := range received {
		if request.path == "/v1/metrics" {
			if !strings.HasPrefix(request.contentType, "application/x-protobuf") {
				t.Errorf("OTLP metrics content type = %q", request.contentType)
			}
			metricPayload = append(metricPayload, request.body...)
		}
	}
	for _, want := range [][]byte{
		[]byte("http.server.requests"),
		[]byte("http.server.errors"),
		[]byte("http.server.duration"),
		[]byte("http.route"),
		[]byte("/inventory/holds/:holdId/confirm"),
		[]byte("http.response.status_code"),
		[]byte("edge-test"),
	} {
		if !bytes.Contains(metricPayload, want) {
			t.Errorf("OTLP metrics payload does not contain %q", want)
		}
	}
	// The caller supplies route templates; raw IDs must never enter the labels.
	for _, forbidden := range [][]byte{[]byte("evt-secret"), []byte("018f0000-0000-7000-8000-000000000000")} {
		if bytes.Contains(metricPayload, forbidden) {
			t.Errorf("OTLP metrics payload contains raw identifier %q", forbidden)
		}
	}
}
