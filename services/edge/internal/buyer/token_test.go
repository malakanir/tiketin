package buyer

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestIssuerRequestsInternalBuyerToken(t *testing.T) {
	var gotPath, gotKey, gotAccount string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotKey, gotAccount = r.URL.Path, r.Header.Get("X-Security-Event-Key"), r.Header.Get("X-Account-Id")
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
