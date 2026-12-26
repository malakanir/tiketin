package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gofiber/fiber/v2"

	"github.com/ticketing-engine/edge/internal/admission"
	"github.com/ticketing-engine/edge/internal/buyer"
)

type fakeIdentity struct {
	mu             sync.Mutex
	authorizeCalls int
	issueCalls     int
	authorizeID    string
	authorizeErr   error
}

func (f *fakeIdentity) AuthorizeAdmission(context.Context, string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.authorizeCalls++
	return f.authorizeID, f.authorizeErr
}

func (f *fakeIdentity) Issue(_ context.Context, accountID string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.issueCalls++
	return "payment-" + accountID, nil
}

func (f *fakeIdentity) counts() (int, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.authorizeCalls, f.issueCalls
}

type recordingQueue struct {
	mu       sync.Mutex
	decision admission.QueueDecision
	err      error
	accounts []string
}

func (q *recordingQueue) Admit(_ context.Context, _, accountID string, _ time.Time) (admission.QueueDecision, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.accounts = append(q.accounts, accountID)
	return q.decision, q.err
}

func (q *recordingQueue) Status(context.Context, string, string, time.Time) (admission.QueueDecision, error) {
	return q.decision, q.err
}

func TestAdmissionDevelopmentQueueBackpressuresPaymentsBootstrap(t *testing.T) {
	redisServer := miniredis.RunT(t)
	queue, err := admission.NewQueue("redis://"+redisServer.Addr(), 8, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer queue.Close()
	identity := &fakeIdentity{}
	app := newTestAdmissionApp(newAdmissionEndpoint([]byte("secret"), 300*time.Second, false, identity, queue))

	var succeeded, waiting int
	for i := 0; i < 128; i++ {
		status, _, body := admissionRequest(t, app, fmt.Sprintf("acct-%d", i), "", false)
		switch status {
		case fiber.StatusOK:
			succeeded++
			claims, err := admission.Authorize([]byte("secret"), stringField(body, "token"), "evt-1", fmt.Sprintf("acct-%d", i), time.Now())
			if err != nil || claims.AccountID != fmt.Sprintf("acct-%d", i) {
				t.Fatalf("invalid admission token: claims=%+v err=%v", claims, err)
			}
		case fiber.StatusTooManyRequests:
			waiting++
			if stringField(body, "code") != "admission_pending" || stringField(body, "queueStatus") == "" {
				t.Fatalf("pending response = %v", body)
			}
		default:
			t.Fatalf("status = %d, body = %v", status, body)
		}
	}
	_, issueCalls := identity.counts()
	if succeeded < 1 || succeeded > 8 || waiting != 128-succeeded || issueCalls != succeeded {
		t.Fatalf("success=%d waiting=%d payments=%d; only admitted requests may bootstrap", succeeded, waiting, issueCalls)
	}
}

func TestAdmissionOIDCRequiresBearerAndUsesCanonicalSubject(t *testing.T) {
	identity := &fakeIdentity{authorizeID: "oidc-subject"}
	queue := &recordingQueue{decision: admission.QueueDecision{Queued: true, Admitted: true, Band: 10}}
	app := newTestAdmissionApp(newAdmissionEndpoint([]byte("secret"), 300*time.Second, true, identity, queue))

	status, _, body := admissionRequest(t, app, "caller-supplied", "", false)
	if status != fiber.StatusUnauthorized || stringField(body, "code") != "buyer_authentication_required" {
		t.Fatalf("missing bearer: status=%d body=%v", status, body)
	}
	if len(queue.accounts) != 0 {
		t.Fatal("unauthenticated request reached queue")
	}

	status, _, body = admissionRequest(t, app, "caller-supplied", "Bearer verified", false)
	if status != fiber.StatusOK {
		t.Fatalf("verified bearer: status=%d body=%v", status, body)
	}
	claims, err := admission.Authorize([]byte("secret"), stringField(body, "token"), "evt-1", "oidc-subject", time.Now())
	if err != nil || claims.AccountID != "oidc-subject" {
		t.Fatalf("token subject: claims=%+v err=%v", claims, err)
	}
	authorizeCalls, issueCalls := identity.counts()
	if authorizeCalls != 1 || issueCalls != 0 || len(queue.accounts) != 1 || queue.accounts[0] != "oidc-subject" {
		t.Fatalf("authorize=%d issue=%d queue=%v", authorizeCalls, issueCalls, queue.accounts)
	}
}

func TestAdmissionOIDCRejectionAndQueueFailureDoNotBootstrap(t *testing.T) {
	identity := &fakeIdentity{authorizeErr: &buyer.IdentityRejected{Status: fiber.StatusUnauthorized}}
	queue := &recordingQueue{decision: admission.QueueDecision{Queued: true, Admitted: true}}
	app := newTestAdmissionApp(newAdmissionEndpoint([]byte("secret"), 300*time.Second, true, identity, queue))
	status, _, _ := admissionRequest(t, app, "caller-supplied", "Bearer invalid", false)
	if status != fiber.StatusUnauthorized || len(queue.accounts) != 0 {
		t.Fatalf("invalid bearer status=%d queue=%v", status, queue.accounts)
	}

	developmentIdentity := &fakeIdentity{}
	unavailable := &recordingQueue{err: errors.New("redis unavailable")}
	developmentApp := newTestAdmissionApp(newAdmissionEndpoint([]byte("secret"), 300*time.Second, false, developmentIdentity, unavailable))
	status, headers, body := admissionRequest(t, developmentApp, "acct-1", "", false)
	_, issueCalls := developmentIdentity.counts()
	if status != fiber.StatusServiceUnavailable || stringField(body, "code") != "admission_queue_unavailable" || issueCalls != 0 || headers.Get("Retry-After") != "1" {
		t.Fatalf("Redis failure: status=%d issue=%d headers=%v body=%v", status, issueCalls, headers, body)
	}
}

func TestAdmissionStatusDoesNotIssueTokenOrPayment(t *testing.T) {
	identity := &fakeIdentity{}
	queue := &recordingQueue{decision: admission.QueueDecision{Queued: false, Band: 22}}
	endpoint := newAdmissionEndpoint([]byte("secret"), 300*time.Second, false, identity, queue)
	app := fiber.New()
	app.Get("/admission/status", endpoint.status)
	response, err := app.Test(httptest.NewRequest(http.MethodGet, "/admission/status?eventId=evt%201", nil))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != fiber.StatusOK {
		t.Fatalf("status = %d", response.StatusCode)
	}
	var body map[string]any
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	_, issueCalls := identity.counts()
	if body["state"] != "not_queued" || body["token"] != nil || issueCalls != 0 {
		t.Fatalf("status body=%v issue=%d", body, issueCalls)
	}
}

func newTestAdmissionApp(endpoint *admissionEndpoint) *fiber.App {
	app := fiber.New()
	app.Get("/admission/status", endpoint.status)
	app.Get("/admission", endpoint.admit)
	app.Post("/admission", endpoint.admit)
	return app
}

func admissionRequest(t *testing.T, app *fiber.App, accountID, authorization string, missingEvent bool) (int, http.Header, map[string]any) {
	t.Helper()
	path := "/admission?eventId=evt-1"
	if missingEvent {
		path = "/admission"
	}
	req := httptest.NewRequest(http.MethodPost, path, nil)
	if accountID != "" {
		req.Header.Set("X-Account-Id", accountID)
	}
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	response, err := app.Test(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	contents, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if len(contents) != 0 {
		if err := json.Unmarshal(contents, &body); err != nil {
			t.Fatalf("invalid response JSON %q: %v", contents, err)
		}
	}
	return response.StatusCode, response.Header, body
}

func stringField(body map[string]any, name string) string {
	value, _ := body[name].(string)
	return strings.TrimSpace(value)
}
