// Package anomaly forwards security observations without delaying buyer traffic.
package anomaly

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"sync"
	"time"
)

const queueSize = 1024

type Event struct {
	AccountID  string    `json:"accountId"`
	Type       string    `json:"type"`
	ResourceID string    `json:"resourceId,omitempty"`
	ObservedAt time.Time `json:"observedAt"`
}

// Recorder is a bounded, single-worker event queue. A full queue drops new
// observations rather than allowing an enumeration burst to exhaust edge memory.
type Recorder struct {
	endpoint string
	key      string
	client   *http.Client
	queue    chan Event
	done     chan struct{}
	once     sync.Once
	wg       sync.WaitGroup
}

func New(endpoint, key string) *Recorder {
	r := &Recorder{
		endpoint: endpoint,
		key:      key,
		client:   &http.Client{Timeout: 2 * time.Second},
		queue:    make(chan Event, queueSize),
		done:     make(chan struct{}),
	}
	r.wg.Add(1)
	go r.run()
	return r
}

func (r *Recorder) Observe(event Event) {
	select {
	case <-r.done:
		return
	default:
	}
	select {
	case r.queue <- event:
	default:
		log.Printf("security observation queue full; event dropped")
	case <-r.done:
	}
}

func (r *Recorder) Close() {
	r.once.Do(func() { close(r.done) })
	r.wg.Wait()
}

func (r *Recorder) run() {
	defer r.wg.Done()
	for {
		select {
		case event := <-r.queue:
			r.send(event)
		case <-r.done:
			for {
				select {
				case event := <-r.queue:
					r.send(event)
				default:
					return
				}
			}
		}
	}
}

func (r *Recorder) send(event Event) {
	body, err := json.Marshal(event)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.endpoint, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Security-Event-Key", r.key)
	res, err := r.client.Do(req)
	if err != nil {
		log.Printf("security observation delivery failed")
		return
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusAccepted {
		log.Printf("security observation rejected with status %d", res.StatusCode)
	}
}
