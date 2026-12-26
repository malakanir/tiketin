import http from 'k6/http';
import { check } from 'k6';
import { Rate } from 'k6/metrics';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

// Scenario 1 from ADR-0010. Thresholds live in the ADR, not here.

const BASE = __ENV.EDGE_URL || 'http://localhost:8000';
const EVENT_ID = __ENV.EVENT_ID || 'evt_loadtest';
const SECTION_ID = __ENV.SECTION_ID || 'ga-main';
// ADR quantity is fixed: each successful hold allocates two GA seats.
const QUANTITY = 2;

const acqSuccess = new Rate('acq_success');
const acqConflict = new Rate('acq_conflict');
const acqThrottled = new Rate('acq_throttled');
const acqError = new Rate('acq_error');

export const options = {
  scenarios: {
    stampede: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '30s', target: Number(__ENV.LOADTEST_VUS || 10000) },
        { duration: '60s', target: Number(__ENV.LOADTEST_VUS || 10000) },
      ],
      gracefulRampDown: '10s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  thresholds: {
    // 409 and 429 are expected outcomes, not failures.
    acq_error: ['rate<0.001'],
    'http_req_duration{name:acquire}': ['p(99)<800'],
  },
};

export default function () {
  // Step 1 — admission token (ADR-0006). Without it the acquire call must 429.
  const adm = http.post(`${BASE}/admission?eventId=${EVENT_ID}`, null, {
    headers: { 'X-Account-Id': `acct-${__VU}` },
    tags: { name: 'admission' },
  });

  if (adm.status === 429) {
    acqThrottled.add(true);
    return;
  }
  acqThrottled.add(false);

  if (adm.status === 0 || adm.status >= 500 || !adm.body) {
    acqError.add(true);
    return;
  }

  const token = adm.json('token');
  if (!token) {
    acqError.add(true);
    return;
  }

  // Step 2 — acquire a hold (ADR-0003).
  const res = http.post(
    `${BASE}/inventory/events/${EVENT_ID}/holds`,
    JSON.stringify({
      accountId: `acct-${__VU}`,
      sectionId: SECTION_ID,
      quantity: QUANTITY,
    }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': uuidv4(),
        'X-Admission-Token': token,
      },
      tags: { name: 'acquire' },
    },
  );

  acqSuccess.add(res.status === 201);
  acqConflict.add(res.status === 409);
  acqError.add(res.status === 0 || res.status >= 500);

  check(res, {
    'no oversell signal (never 500 on capacity)': (r) => r.status !== 500,
  });
}

export function handleSummary(data) {
  return {
    'loadtest/reports/last-stampede.json': JSON.stringify(data, null, 2),
    stdout: summarize(data),
  };
}

function summarize(data) {
  const m = data.metrics;
  const line = (n) => `${n}: ${JSON.stringify(m[n]?.values ?? {})}`;
  return [
    '',
    '=== stampede summary ===',
    line('acq_success'),
    line('acq_conflict'),
    line('acq_throttled'),
    line('acq_error'),
    line('http_req_duration'),
    '',
    'Authoritative sold counts are verified by loadtest/run.ps1 against the',
    'inventory API and the ledger — a k6 summary cannot prove 0 oversell.',
    '',
  ].join('\n');
}
