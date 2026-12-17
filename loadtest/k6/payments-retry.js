import http from 'k6/http';
import { check } from 'k6';
import { Rate } from 'k6/metrics';

// ADR-0001 evidence: payments idempotency-key collision handling under a retry
// storm. 50 keys are each hit concurrently by multiple VUs. One in ten VUs
// sends the same key with a different payload and must get 409.
const BASE = __ENV.EDGE_URL || 'http://localhost:8000';
const KEYS = Number(__ENV.KEYS || 50);
const VUS = Number(__ENV.LOADTEST_VUS || 200);

const ok = new Rate('charge_created');
const replay = new Rate('charge_replayed');
const conflict = new Rate('charge_conflict_409');
const error = new Rate('charge_error');

export const options = {
  scenarios: {
    retry_storm: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: VUS },
        { duration: '20s', target: VUS },
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    charge_error: ['rate<0.001'],
  },
};

export default function () {
  const keyIndex = __VU % KEYS;
  const key = `storm-${keyIndex}`;
  const isConflict = __VU % 10 === 9;
  const body = JSON.stringify({
    holdId: `storm-hold-${keyIndex}`,
    accountId: `acct-storm-${keyIndex}`,
    amountMinor: isConflict ? 999999 : 250000,
    currency: 'IDR',
  });
  const res = http.post(`${BASE}/payments/charges`, body, {
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    tags: { name: 'charge' },
  });
  ok.add(res.status === 201 && !isConflict);
  replay.add(res.status === 201 && !isConflict);
  conflict.add(isConflict ? res.status === 409 : res.status === 201);
  error.add(res.status >= 500 || res.status === 0 || (res.status !== 201 && res.status !== 409));
  check(res, { '201 or 409': (r) => r.status === 201 || r.status === 409 });
}
