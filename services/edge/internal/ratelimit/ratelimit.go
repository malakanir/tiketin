// Package ratelimit enforces per-account and per-payment-instrument request
// limits in Redis (ADR-0006, ADR-0007, ADR-0010 scenario 5).
//
// Counters are fixed windows of WindowMs. Redis errors are returned to the
// caller, which fails closed (503) instead of letting traffic through.
package ratelimit

import (
	"context"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"
)

var fixedWindow = redis.NewScript(`
local acct = redis.call('INCR', KEYS[1])
if acct == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
if acct > tonumber(ARGV[2]) then return 0 end
if ARGV[4] == '1' then
  local inst = redis.call('INCR', KEYS[2])
  if inst == 1 then redis.call('PEXPIRE', KEYS[2], ARGV[1]) end
  if inst > tonumber(ARGV[3]) then return 0 end
end
return 1
`)

type Limiter struct {
	client *redis.Client
	limit  int64
	window time.Duration
}

func New(redisURL string, limit int64, window time.Duration) (*Limiter, error) {
	if limit < 1 {
		return nil, fmt.Errorf("rate limit must be >= 1, got %d", limit)
	}
	opts, err := redis.ParseURL(redisURL)
	if err != nil {
		return nil, fmt.Errorf("parse REDIS_URL: %w", err)
	}
	// Fail closed fast when Redis is unreachable instead of blocking the
	// request for seconds on dial/read retries.
	opts.DialTimeout = 300 * time.Millisecond
	opts.ReadTimeout = 300 * time.Millisecond
	opts.WriteTimeout = 300 * time.Millisecond
	opts.MaxRetries = -1
	return &Limiter{
		client: redis.NewClient(opts),
		limit:  limit,
		window: window,
	}, nil
}

func (l *Limiter) Ping(ctx context.Context) error {
	return l.client.Ping(ctx).Err()
}

func (l *Limiter) Close() error {
	return l.client.Close()
}

// Allow reports whether one more hold request may pass for the account and,
// when instrument is non-empty, for the shared payment instrument.
func (l *Limiter) Allow(ctx context.Context, eventID, accountID, instrument string) (bool, error) {
	accountKey := fmt.Sprintf("edge:rl:acct:%s:%s", eventID, accountID)
	instrumentKey := "edge:rl:instrument:" + instrument
	hasInstrument := "0"
	if instrument != "" {
		hasInstrument = "1"
	}
	res, err := fixedWindow.Run(ctx, l.client,
		[]string{accountKey, instrumentKey},
		l.window.Milliseconds(), l.limit, l.limit, hasInstrument,
	).Int64()
	if err != nil {
		return false, err
	}
	return res == 1, nil
}
