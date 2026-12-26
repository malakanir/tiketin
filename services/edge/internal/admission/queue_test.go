package admission

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
)

const testBandStart = int64(1_700_000_010) // exactly divisible by 30 seconds

func TestQueueStagedReleaseRetryAndGrantRecovery(t *testing.T) {
	server := miniredis.RunT(t)
	q := newTestQueue(t, server.Addr(), 2)
	now := time.Unix(testBandStart, 0)

	first, err := q.Admit(context.Background(), "evt-1", "acct-1", now)
	if err != nil {
		t.Fatal(err)
	}
	if !first.Admitted || first.Band != BandAt(now) || first.Released != 1 {
		t.Fatalf("first decision = %+v", first)
	}
	waiting, err := q.Admit(context.Background(), "evt-1", "acct-2", now)
	if err != nil {
		t.Fatal(err)
	}
	if waiting.Admitted || !waiting.Queued || waiting.Band != first.Band || waiting.RetryAfter != 15*time.Second {
		t.Fatalf("waiting decision = %+v", waiting)
	}

	// A second Queue client models an edge restart using the same durable
	// Redis state. Refreshing a grant neither changes bands nor spends a slot.
	recovered := newTestQueue(t, server.Addr(), 2)
	again, err := recovered.Admit(context.Background(), "evt-1", "acct-1", now.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if !again.Admitted || again.Band != first.Band || again.Released != 1 {
		t.Fatalf("recovered decision = %+v", again)
	}
	second, err := recovered.Admit(context.Background(), "evt-1", "acct-2", now.Add(15*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if !second.Admitted || second.Band != first.Band || second.Released != 2 {
		t.Fatalf("second release = %+v", second)
	}
	third, err := q.Admit(context.Background(), "evt-1", "acct-3", now.Add(15*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if third.Admitted || third.RetryAfter != 15*time.Second {
		t.Fatalf("band budget decision = %+v", third)
	}
}

func TestQueueSelectionInsideBandIsNotFIFO(t *testing.T) {
	server := miniredis.RunT(t)
	q := newTestQueue(t, server.Addr(), 2)
	now := time.Unix(testBandStart, 0)
	winners := map[string]bool{}
	// The second slot has two eligible members. Across independent events both
	// must be able to win, independently of their joining order.
	for i := 0; i < 32; i++ {
		event := fmt.Sprintf("evt-%d", i)
		for _, account := range []string{"first", "second", "third"} {
			if _, err := q.Admit(context.Background(), event, account, now); err != nil {
				t.Fatal(err)
			}
		}
		for _, account := range []string{"second", "third"} {
			decision, err := q.Admit(context.Background(), event, account, now.Add(15*time.Second))
			if err != nil {
				t.Fatal(err)
			}
			if decision.Admitted {
				winners[account] = true
			}
		}
	}
	if !winners["second"] || !winners["third"] {
		t.Fatalf("only FIFO winner observed: %+v", winners)
	}
}

func TestQueueConcurrentReleaseSpendsEachSlotOnce(t *testing.T) {
	server := miniredis.RunT(t)
	const accounts = 64
	q := newTestQueue(t, server.Addr(), accounts)
	now := time.Unix(testBandStart, 0)
	for i := 0; i < accounts; i++ {
		if _, err := q.Admit(context.Background(), "evt-race", fmt.Sprintf("acct-%d", i), now); err != nil {
			t.Fatal(err)
		}
	}
	var wg sync.WaitGroup
	grants := make(chan int, accounts)
	for i := 0; i < accounts; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			decision, err := q.Admit(context.Background(), "evt-race", fmt.Sprintf("acct-%d", i), now.Add(30*time.Second))
			if err != nil {
				t.Errorf("Admit: %v", err)
				return
			}
			if decision.Admitted {
				grants <- 1
			}
		}(i)
	}
	wg.Wait()
	close(grants)
	total := 0
	for grant := range grants {
		total += grant
	}
	status, err := q.Status(context.Background(), "evt-race", "acct-0", now.Add(30*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if total != accounts || status.Released != accounts || status.Waiting != 0 {
		t.Fatalf("grants=%d status=%+v, want exactly %d", total, status, accounts)
	}
}

func TestQueueScopesBandsAccountsAndEvents(t *testing.T) {
	server := miniredis.RunT(t)
	q := newTestQueue(t, server.Addr(), 1)
	now := time.Unix(testBandStart, 0)
	if decision, err := q.Admit(context.Background(), "evt-1", "acct-1", now); err != nil || !decision.Admitted {
		t.Fatalf("event 1: decision=%+v err=%v", decision, err)
	}
	if decision, err := q.Admit(context.Background(), "evt-2", "acct-1", now); err != nil || !decision.Admitted {
		t.Fatalf("event 2: decision=%+v err=%v", decision, err)
	}
	if decision, err := q.Admit(context.Background(), "evt-1", "acct-2", now.Add(30*time.Second)); err != nil || !decision.Admitted {
		t.Fatalf("next band: decision=%+v err=%v", decision, err)
	}
}

func TestQueueStatusDoesNotRegisterBuyer(t *testing.T) {
	server := miniredis.RunT(t)
	q := newTestQueue(t, server.Addr(), 1)
	now := time.Unix(testBandStart, 0)
	before, err := q.Status(context.Background(), "evt-1", "acct-1", now)
	if err != nil {
		t.Fatal(err)
	}
	if before.Queued || before.Admitted || before.Band != BandAt(now) {
		t.Fatalf("unknown status = %+v", before)
	}
	if len(server.Keys()) != 0 {
		t.Fatalf("status created Redis keys: %v", server.Keys())
	}
	if _, err := q.Admit(context.Background(), "evt-1", "acct-1", now); err != nil {
		t.Fatal(err)
	}
	after, err := q.Status(context.Background(), "evt-1", "acct-1", now.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if !after.Queued || !after.Admitted || after.Released != 1 {
		t.Fatalf("admitted status = %+v", after)
	}
}

func TestQueueFailsClosedWhenRedisIsUnavailable(t *testing.T) {
	server := miniredis.RunT(t)
	q := newTestQueue(t, server.Addr(), 1)
	server.Close()
	if _, err := q.Admit(context.Background(), "evt-1", "acct-1", time.Now()); err == nil {
		t.Fatal("expected Redis error")
	}
}

func TestQueueRejectsInvalidConfiguration(t *testing.T) {
	if _, err := NewQueue("redis://localhost:0", 0, time.Hour); err == nil {
		t.Fatal("expected release configuration error")
	}
	if _, err := NewQueue("redis://localhost:0", 1, 0); err == nil {
		t.Fatal("expected retention configuration error")
	}
}

func newTestQueue(t *testing.T, addr string, releases int64) *Queue {
	t.Helper()
	q, err := NewQueue("redis://"+addr, releases, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = q.Close() })
	return q
}
