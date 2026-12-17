// Package availability polls the inventory service for per-event
// availability snapshots and fans each snapshot out to every WebSocket
// subscriber for that event. One poller serves all clients of an event, so a
// thousand waiting buyers cost inventory one request per interval, not a
// thousand (ADR-0001: fan-out is the edge's job, inventory stays untouched).
package availability

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Hub owns one goroutine per event that currently has subscribers.
type Hub struct {
	upstream string
	interval time.Duration
	client   *http.Client

	mu    sync.Mutex
	rooms map[string]*room
}

type room struct {
	eventID string

	mu   sync.Mutex
	subs map[chan []byte]struct{}
	last []byte
	stop chan struct{}
}

func NewHub(upstream string, interval time.Duration) *Hub {
	if interval < 10*time.Millisecond {
		interval = 10 * time.Millisecond
	}
	return &Hub{
		upstream: strings.TrimRight(upstream, "/"),
		interval: interval,
		// Polling must never pile up behind a slow inventory response: each
		// interval starts at most one request and a hung one is abandoned.
		client: &http.Client{Timeout: 2 * time.Second},
		rooms:  make(map[string]*room),
	}
}

// Subscribe joins the fan-out for eventID. It returns the latest snapshot
// already known for the event (may be nil), a channel that receives each
// newer snapshot, and a cancel func that must be called when the client goes
// away. The channel is buffered to one snapshot: a slow subscriber gets the
// newest state, never a backlog of stale states.
func (h *Hub) Subscribe(eventID string) (last []byte, updates <-chan []byte, cancel func()) {
	h.mu.Lock()
	r := h.rooms[eventID]
	if r == nil {
		r = &room{
			eventID: eventID,
			subs:    make(map[chan []byte]struct{}),
			stop:    make(chan struct{}),
		}
		h.rooms[eventID] = r
		go h.poll(r)
	}
	h.mu.Unlock()

	ch := make(chan []byte, 1)
	r.mu.Lock()
	r.subs[ch] = struct{}{}
	last = r.last
	r.mu.Unlock()

	var once sync.Once
	cancel = func() {
		once.Do(func() {
			r.mu.Lock()
			delete(r.subs, ch)
			remaining := len(r.subs)
			r.mu.Unlock()
			if remaining > 0 {
				return
			}
			h.mu.Lock()
			if h.rooms[eventID] == r {
				delete(h.rooms, eventID)
				close(r.stop)
			}
			h.mu.Unlock()
		})
	}
	return last, ch, cancel
}

// ActiveEvents reports how many events currently have a poller.
func (h *Hub) ActiveEvents() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.rooms)
}

func (h *Hub) poll(r *room) {
	h.refresh(r)
	ticker := time.NewTicker(h.interval)
	defer ticker.Stop()
	for {
		select {
		case <-r.stop:
			return
		case <-ticker.C:
			h.refresh(r)
		}
	}
}

func (h *Hub) refresh(r *room) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	endpoint := h.upstream + "/events/" + url.PathEscape(r.eventID) + "/availability"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return
	}
	res, err := h.client.Do(req)
	if err != nil {
		return
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		// Unknown events and inventory errors are not snapshots: keep the
		// last good one (if any) and try again next tick.
		return
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil || !json.Valid(body) {
		return
	}

	r.mu.Lock()
	r.last = body
	for ch := range r.subs {
		select {
		case ch <- body:
		default:
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- body:
			default:
			}
		}
	}
	r.mu.Unlock()
}
