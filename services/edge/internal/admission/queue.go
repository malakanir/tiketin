package admission

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"
)

// QueueDecision is band-local admission state. There is deliberately no global
// queue position; waiting order within a band is randomized by Redis.
type QueueDecision struct {
	Queued     bool
	Admitted   bool
	Band       int64
	RetryAfter time.Duration
	Waiting    int64
	Released   int64
}

// Queue stores queue membership and release grants in Redis. An atomic script
// spends each release slot once, and grants survive an edge process restart.
type Queue struct {
	client          *redis.Client
	releasesPerBand int64
	retention       time.Duration
}

var admitScript = redis.NewScript(`
local record = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local capacity = tonumber(ARGV[3])
local retention = tonumber(ARGV[4])
local account = ARGV[5]
local prefix = ARGV[6]
local band = redis.call('GET', record)
if not band then
  band = math.floor(now / window)
  redis.call('SET', record, band)
end
band = tonumber(band)
local waiting = prefix .. band .. ':waiting'
local admitted = prefix .. band .. ':admitted'
local count = prefix .. band .. ':count'
local expiry = math.max(1, (band + 2) * window + retention - now)
redis.call('PEXPIRE', record, expiry)
if redis.call('SISMEMBER', admitted, account) == 1 then
  redis.call('PEXPIRE', waiting, expiry)
  redis.call('PEXPIRE', admitted, expiry)
  redis.call('PEXPIRE', count, expiry)
  return {1, band, 0, redis.call('SCARD', waiting), tonumber(redis.call('GET', count) or '0')}
end
redis.call('SADD', waiting, account)
redis.call('PEXPIRE', waiting, expiry)
redis.call('PEXPIRE', admitted, expiry)
redis.call('PEXPIRE', count, expiry)
local elapsed = now - band * window
if elapsed < 0 then elapsed = 0 end
if elapsed > window then elapsed = window end
local due = math.floor(capacity * elapsed / window) + 1
if due > capacity then due = capacity end
local released = tonumber(redis.call('GET', count) or '0')
if released >= due then
  local retry
  if released >= capacity then
    retry = (band + 1) * window - now
  else
    retry = band * window + math.floor(released * window / capacity) - now
  end
  if retry < 1 then retry = 1 end
  return {0, band, retry, redis.call('SCARD', waiting), released}
end
local selected = redis.call('SRANDMEMBER', waiting)
if not selected then return {0, band, 1000, 0, released} end
redis.call('SREM', waiting, selected)
redis.call('SADD', admitted, selected)
redis.call('SET', count, released + 1, 'PX', expiry)
redis.call('PEXPIRE', waiting, expiry)
redis.call('PEXPIRE', admitted, expiry)
if selected == account then
  return {1, band, 0, redis.call('SCARD', waiting), released + 1}
end
return {0, band, 1, redis.call('SCARD', waiting), released + 1}
`)

var statusScript = redis.NewScript(`
local band = redis.call('GET', KEYS[1])
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local capacity = tonumber(ARGV[3])
local account = ARGV[4]
local prefix = ARGV[5]
if not band then return {-1, math.floor(now / window), 0, 0, 0} end
band = tonumber(band)
local waiting = prefix .. band .. ':waiting'
local admitted = prefix .. band .. ':admitted'
local count = prefix .. band .. ':count'
local released = tonumber(redis.call('GET', count) or '0')
if redis.call('SISMEMBER', admitted, account) == 1 then
  return {1, band, 0, redis.call('SCARD', waiting), released}
end
local elapsed = now - band * window
if elapsed < 0 then elapsed = 0 end
if elapsed > window then elapsed = window end
local due = math.floor(capacity * elapsed / window) + 1
if due > capacity then due = capacity end
local retry = 1
if released >= due then
  if released >= capacity then
    retry = (band + 1) * window - now
  else
    retry = band * window + math.floor(released * window / capacity) - now
  end
  if retry < 1 then retry = 1 end
end
return {0, band, retry, redis.call('SCARD', waiting), released}
`)

// NewQueue configures a Redis-backed band queue. releasesPerBand is the total
// budget for each 30-second band; retention keeps state after its release
// window so approved buyers can safely retry after an edge restart.
func NewQueue(redisURL string, releasesPerBand int64, retention time.Duration) (*Queue, error) {
	if releasesPerBand < 1 {
		return nil, fmt.Errorf("admission releases per band must be >= 1, got %d", releasesPerBand)
	}
	if retention <= 0 {
		return nil, fmt.Errorf("admission queue retention must be positive, got %s", retention)
	}
	opts, err := redis.ParseURL(redisURL)
	if err != nil {
		return nil, fmt.Errorf("parse REDIS_URL: %w", err)
	}
	// Admission fails closed rather than holding buyer requests for seconds
	// when Redis is unavailable (ADR-0010 scenario 4).
	opts.DialTimeout = 300 * time.Millisecond
	opts.ReadTimeout = 300 * time.Millisecond
	opts.WriteTimeout = 300 * time.Millisecond
	opts.MaxRetries = -1
	return &Queue{client: redis.NewClient(opts), releasesPerBand: releasesPerBand, retention: retention}, nil
}

func (q *Queue) Close() error { return q.client.Close() }

// Admit registers an account once, releases at most one randomly selected
// member, and reports whether this caller owns a grant. Replaying an approved
// request preserves its original band and consumes no additional slot.
func (q *Queue) Admit(ctx context.Context, eventID, accountID string, now time.Time) (QueueDecision, error) {
	if eventID == "" || accountID == "" {
		return QueueDecision{}, errors.New("event and account are required")
	}
	eventKey, accountKey := queueIdentifiers(eventID, accountID)
	result, err := admitScript.Run(ctx, q.client, []string{accountRecordKey(eventKey, accountKey)},
		now.UnixMilli(), queueWindowMillis(), q.releasesPerBand,
		q.retention.Milliseconds(), accountKey, queuePrefix(eventKey)).Int64Slice()
	if err != nil {
		return QueueDecision{}, err
	}
	return queueDecision(result)
}

// Status reads state without registering a buyer or spending a release slot.
func (q *Queue) Status(ctx context.Context, eventID, accountID string, now time.Time) (QueueDecision, error) {
	if eventID == "" || accountID == "" {
		return QueueDecision{}, errors.New("event and account are required")
	}
	eventKey, accountKey := queueIdentifiers(eventID, accountID)
	result, err := statusScript.Run(ctx, q.client, []string{accountRecordKey(eventKey, accountKey)},
		now.UnixMilli(), queueWindowMillis(), q.releasesPerBand,
		accountKey, queuePrefix(eventKey)).Int64Slice()
	if err != nil {
		return QueueDecision{}, err
	}
	return queueDecision(result)
}

func queueDecision(result []int64) (QueueDecision, error) {
	if len(result) != 5 {
		return QueueDecision{}, fmt.Errorf("admission queue returned %d fields", len(result))
	}
	return QueueDecision{
		Queued: result[0] >= 0, Admitted: result[0] == 1, Band: result[1],
		RetryAfter: time.Duration(result[2]) * time.Millisecond,
		Waiting:    result[3], Released: result[4],
	}, nil
}

func queueWindowMillis() int64 { return int64(BandSeconds) * 1000 }

func queueIdentifiers(eventID, accountID string) (string, string) {
	event := sha256.Sum256([]byte(eventID))
	account := sha256.Sum256([]byte(accountID))
	return hex.EncodeToString(event[:]), hex.EncodeToString(account[:])
}

func queuePrefix(eventKey string) string {
	return "edge:admission:v1:{" + eventKey + "}:"
}

func accountRecordKey(eventKey, accountKey string) string {
	return queuePrefix(eventKey) + "buyer:" + accountKey
}
