package buyer

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAuthorizeAdmissionUsesVerifiedPaymentsSubject(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/identity/admissions" {
			t.Errorf("path = %q", r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer external-secret" {
			t.Errorf("authorization was not forwarded")
		}
		if r.Header.Get("X-Account-Id") != "" || r.Header.Get("X-Admin-Key") != "" {
			t.Errorf("caller identity or development admin key was forwarded")
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"accountId": "oidc-subject"})
	}))
	defer server.Close()
	issuer := New(server.URL+"/internal/buyer-token", "dev-admin-key", true)
	accountID, err := issuer.AuthorizeAdmission(context.Background(), "Bearer external-secret")
	if err != nil || accountID != "oidc-subject" {
		t.Fatalf("AuthorizeAdmission: account %q, error %v", accountID, err)
	}
}

func TestAuthorizeAdmissionRejectsBuyerAndFailsClosed(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		status     int
		rejected   bool
	}{
		{name: "invalid bearer", status: http.StatusUnauthorized, rejected: true},
		{name: "staff not a buyer", status: http.StatusForbidden, rejected: true},
		{name: "payments unavailable", status: http.StatusServiceUnavailable},
		{name: "untrusted response", body: `{"accountId":""}`, status: http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer server.Close()
			issuer := New(server.URL+"/internal/buyer-token", "key", true)
			_, err := issuer.AuthorizeAdmission(context.Background(), "Bearer credential")
			if err == nil {
				t.Fatal("expected error")
			}
			var rejected *IdentityRejected
			if tc.rejected != errors.As(err, &rejected) {
				t.Fatalf("IdentityRejected = %v for %v", rejected, err)
			}
			if tc.rejected && rejected.Status != tc.status {
				t.Fatalf("status = %d", rejected.Status)
			}
		})
	}
}

func TestIssuerRequestsInternalBuyerToken(t *testing.T) {
	var gotPath, gotKey, gotAccount string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotKey, gotAccount = r.URL.Path, r.Header.Get("X-Admin-Key"), r.Header.Get("X-Account-Id")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"accessToken":"token-for-buyer","tokenType":"Bearer","expiresIn":900}`))
	}))
	defer server.Close()

	issuer := New(server.URL+"/internal/buyer-token", "an-internal-key", true)
	token, err := issuer.Issue(context.Background(), "buyer-123")
	if err != nil || token != "token-for-buyer" {
		t.Fatalf("Issue() = %q, %v", token, err)
	}
	if gotPath != "/internal/buyer-token" || gotKey != "an-internal-key" || gotAccount != "buyer-123" {
		t.Fatalf("request %s key=%q account=%q", gotPath, gotKey, gotAccount)
	}
}

func TestIssuerIsDisabledOutsideDevelopment(t *testing.T) {
	called := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()
	issuer := New(server.URL, "key", false)
	token, err := issuer.Issue(context.Background(), "buyer-123")
	if err != nil || token != "" || called {
		t.Fatalf("disabled Issue() = %q, %v, called=%v", token, err, called)
	}
}

func TestIssuerRejectsErrorAndEmptyTokens(t *testing.T) {
	for _, response := range []struct {
		status int
		body   string
	}{
		{http.StatusInternalServerError, `{}`},
		{http.StatusOK, `{}`},
		{http.StatusOK, `not-json`},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(response.status)
			_, _ = w.Write([]byte(response.body))
		}))
		issuer := New(server.URL, "key", true)
		if token, err := issuer.Issue(context.Background(), "buyer-123"); err == nil || token != "" {
			t.Errorf("response %d %q = %q, %v", response.status, response.body, token, err)
		}
		server.Close()
	}
}
