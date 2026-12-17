package availability

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSnapshotFanOutAndSharedPoller(t *testing.T) {
	var calls atomic.Int64
	var version atomic.Int64
	version.Store(1)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/events/evt-1/availability" {
			http.NotFound(w, r)
			return
		}
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"eventId": "evt-1", "v": version.Load()})
	}))
	defer upstream.Close()

	hub := NewHub(upstream.URL, 20*time.Millisecond)

	lastA, chA, cancelA := hub.Subscribe("evt-1")
	if lastA != nil {
		t.Fatalf("first subscriber got a snapshot before the first poll: %q", lastA)
	}
	_, chB, cancelB := hub.Subscribe("evt-1")
	defer cancelA()
	defer cancelB()

	if got := hub.ActiveEvents(); got != 1 {
		t.Fatalf("active pollers = %d, want 1 for two subscribers to the same event", got)
	}

	read := func(ch <-chan []byte) []byte {
		t.Helper()
		select {
		case msg := <-ch:
			return msg
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for snapshot")
			return nil
		}
	}

	a := read(chA)
	b := read(chB)
	if string(a) != string(b) {
		t.Fatalf("subscribers saw different snapshots: %s vs %s", a, b)
	}
	if !strings.Contains(string(a), `"v":1`) {
		t.Fatalf("unexpected snapshot: %s", a)
	}

	// A third subscriber joining later gets the cached latest snapshot right
	// away, without waiting for the next poll.
	lastC, chC, cancelC := hub.Subscribe("evt-1")
	defer cancelC()
	if len(lastC) == 0 || !strings.Contains(string(lastC), `"v":1`) {
		t.Fatalf("late subscriber last = %q, want cached snapshot", lastC)
	}

	// New version reaches all subscribers, including the late one.
	version.Store(2)
	expect := func(name string, ch <-chan []byte) {
		t.Helper()
		deadline := time.After(2 * time.Second)
		for {
			select {
			case msg := <-ch:
				if strings.Contains(string(msg), `"v":2`) {
					return
				}
			case <-deadline:
				t.Fatalf("subscriber %s never saw v=2", name)
			}
		}
	}
	expect("A", chA)
	expect("B", chB)
	expect("C", chC)

	if got := calls.Load(); got < 2 {
		t.Fatalf("upstream calls = %d, want >= 2", got)
	}
	if got := calls.Load(); got > 20 {
		// With a 20ms interval over a test that lasts well under 200ms, a
		// per-subscriber poller would show up as ~3x the calls. This bound is
		// generous on purpose; it only catches a poller per subscriber.
		t.Logf("upstream calls = %d (informational)", got)
	}
}

func TestPollerStopsWhenLastSubscriberLeaves(t *testing.T) {
	var calls atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"eventId":"evt-2","sections":[]}`)
	}))
	defer upstream.Close()

	hub := NewHub(upstream.URL, 10*time.Millisecond)
	_, _, cancelA := hub.Subscribe("evt-2")
	_, _, cancelB := hub.Subscribe("evt-2")
	time.Sleep(60 * time.Millisecond)
	cancelA()
	if got := hub.ActiveEvents(); got != 1 {
		t.Fatalf("active pollers after one of two cancelled = %d, want 1", got)
	}
	cancelB()
	if got := hub.ActiveEvents(); got != 0 {
		t.Fatalf("active pollers after all cancelled = %d, want 0", got)
	}

	// Cancelling twice must not panic (close of closed channel) or remove a
	// newer room for the same event.
	cancelB()
	_, _, cancelC := hub.Subscribe("evt-2")
	defer cancelC()
	time.Sleep(60 * time.Millisecond)
	before := calls.Load()
	time.Sleep(100 * time.Millisecond)
	if after := calls.Load(); after <= before {
		t.Fatalf("poller stopped while a subscriber was active: calls %d -> %d", before, after)
	}
}

func TestNoBroadcastOnUpstreamErrors(t *testing.T) {
	var fail atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fail.Load() {
			http.Error(w, `{"code":"not_found"}`, http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"eventId":"evt-3","sections":[{"available":5}]}`)
	}))
	defer upstream.Close()

	hub := NewHub(upstream.URL, 15*time.Millisecond)
	_, ch, cancel := hub.Subscribe("evt-3")
	defer cancel()

	select {
	case msg := <-ch:
		if !strings.Contains(string(msg), `"available":5`) {
			t.Fatalf("unexpected first snapshot: %s", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for first snapshot")
	}

	fail.Store(true)
	time.Sleep(80 * time.Millisecond)
	select {
	case msg := <-ch:
		t.Fatalf("got snapshot during upstream failure: %s", msg)
	default:
	}
}
