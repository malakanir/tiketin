package admission

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
)

func TestQueueStagedReleaseRetryAndGrantRecovery(t *testing.T) {
	server := miniredis.RunT(t)
	q := newTestQueue(t, server.Addr(), 2)
	now := time.Unix(1_700_000_000, 0)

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

	// Refreshing an existing admission neither joins another band nor spends a
	// second slot. A second Queue client models an edge process restart.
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
	now := time.Unix(1_700_000_000, 0)
	winners := map[string]bool{}
	// The second slot has two eligible members. Across independent events both
	// must be able to win, regardless of which one joined first.
	for i := 0; i < 24; i++ {
		event := fmt.Sprintf("evt-%d", i)
		for _, account := range []string{"first", "second", "third"} {
			if _, err := q.Admit(context.Background(), event, account, now); err != nil {
				t.Fatal(err)
			}
		}
		// Pick whichever of the latter two calls wins at the next slot. This
		// assertion is about the set of eligible winners, not a seeded sequence.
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

func TestQueueScopesBandsAccountsAndEvents(t *testing.T) {
	server := miniredis.RunT(t)
	q := newTestQueue(t, server.Addr(), 1)
	now := time.Unix(1_700_000_000, 0)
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
	now := time.Unix(1_700_000_000, 0)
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

func newTestQueue(t *testing.T, addr string, releases int64) *Queue {
	t.Helper()
	q, err := NewQueue("redis://"+addr, releases, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = q.Close() })
	return q
}
