import http from 'k6/http';
import { check } from 'k6';

// ADR-0001 evidence: compare edge (Go/Fiber) and a Django equivalent under the
// same admission load. The Django target is loadtest/django_equivalent.
const BASE = __ENV.TARGET_URL || __ENV.EDGE_URL || 'http://localhost:8000';
const VUS = Number(__ENV.LOADTEST_VUS || 500);
const HOLD = __ENV.HOLD || '30s';

export const options = {
  scenarios: {
    admission: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: VUS },
        { duration: HOLD, target: VUS },
      ],
      gracefulRampDown: '5s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  thresholds: {
    http_req_failed: ['rate<0.01'],
  },
};

export default function () {
  const res = http.get(`${BASE}/admission?eventId=evt_loadtest`, {
    headers: { 'X-Account-Id': `acct-${__VU}` },
    tags: { name: 'admission' },
  });
  check(res, { 'status 200': (r) => r.status === 200 });
}
