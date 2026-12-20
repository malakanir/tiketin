package anomaly

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestRecorderFlushesObservationOnClose(t *testing.T) {
	received := make(chan Event, 1)
	var gotKey string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotKey = r.Header.Get("X-Security-Event-Key")
		var event Event
		if err := json.NewDecoder(r.Body).Decode(&event); err != nil {
			t.Errorf("decode event: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		received <- event
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()

	recorder := New(server.URL, "internal-test-key")
	now := time.Now().UTC()
	want := Event{AccountID: "acct-1", Type: "unpublished_read", ResourceID: "event-1", ObservedAt: now}
	recorder.Observe(want)
	recorder.Close()

	select {
	case got := <-received:
		if got.AccountID != want.AccountID || got.Type != want.Type || got.ResourceID != want.ResourceID || !got.ObservedAt.Equal(now) {
			t.Fatalf("event mismatch: got %#v, want %#v", got, want)
		}
	case <-time.After(time.Second):
		t.Fatal("event was not delivered before Close returned")
	}
	if gotKey != "internal-test-key" {
		t.Fatalf("internal key mismatch: %q", gotKey)
	}

	// Observe after shutdown must not block or panic.
	recorder.Observe(want)
	recorder.Close()
}
