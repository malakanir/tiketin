import http from 'k6/http';
import { check } from 'k6';
import { Rate } from 'k6/metrics';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

// ADR-0010 scenario 1. Keep approved thresholds unchanged.
const BASE = __ENV.EDGE_URL || 'http://localhost:8000';
const PAYMENTS = (__ENV.PAYMENTS_URL || `${BASE}/payments`).replace(/\/$/, '');
const EVENT_ID = __ENV.EVENT_ID || 'evt_loadtest';
const GA_SECTION = __ENV.GA_SECTION || 'ga-main';
const ASSIGNED_SECTION = __ENV.ASSIGNED_SECTION || 'assigned-main';
const VUS = Number(__ENV.LOADTEST_VUS || 10000);
const acqSuccess = new Rate('acq_success');
const acqConflict = new Rate('acq_conflict');
const acqThrottled = new Rate('acq_throttled');
const acqError = new Rate('acq_error');
const chargeError = new Rate('charge_error');

export const options = {
  scenarios: {
    stampede: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [{ duration: '30s', target: VUS }, { duration: '60s', target: VUS }],
      gracefulRampDown: '10s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  // Admission throttling and capacity competition are expected outcomes.
  http: { responseCallback: http.expectedStatuses(200, 201, 204, 400, 409, 429) },
  thresholds: {
    acq_error: ['rate<0.001'],
    charge_error: ['rate<0.001'],
    'http_req_failed': ['rate<0.001'],
    'http_req_duration{name:acquire}': ['p(99)<800'],
  },
};

export default function () {
  const accountId = `acct-${__VU}`;
  // Preserve the advertised capacity ratio without silently excluding assigned
  // seating from the acceptance test. Both sections are charged to SOLD.
  const sectionId = __VU % 10 < 7 ? GA_SECTION : ASSIGNED_SECTION;
  // One W3C trace for admission -> inventory -> payment in this iteration.
  const traceparent = `00-${uuidv4().replaceAll('-', '')}-${uuidv4().replaceAll('-', '').slice(0, 16)}-01`;
  const adm = http.post(`${BASE}/admission?eventId=${encodeURIComponent(EVENT_ID)}`, null, {
    headers: { 'X-Account-Id': accountId, traceparent }, tags: { name: 'admission' },
  });
  if (adm.status === 429) { acqThrottled.add(true); return; }
  acqThrottled.add(false);
  if (adm.status !== 200 || !adm.body) { acqError.add(true); return; }
  const token = adm.json('token');
  const paymentToken = adm.json('paymentToken');
  if (!token || !paymentToken) { acqError.add(true); return; }

  const res = http.post(`${BASE}/inventory/events/${encodeURIComponent(EVENT_ID)}/holds`, JSON.stringify({
    accountId, sectionId, quantity: 1,
  }), {
    headers: {
      'Content-Type': 'application/json', 'Idempotency-Key': uuidv4(),
      'X-Admission-Token': token, traceparent,
    },
    tags: { name: 'acquire' },
  });
  acqSuccess.add(res.status === 201);
  acqConflict.add(res.status === 409);
  acqError.add(res.status !== 201 && res.status !== 409 && res.status !== 429);
  check(res, { 'capacity and races are never server errors': (r) => r.status < 500 && r.status !== 0 });
  if (res.status !== 201) return;

  const holdId = res.json('holdId');
  const charge = http.post(`${PAYMENTS}/charges`, JSON.stringify({
    holdId, amountMinor: 250000, currency: 'IDR',
  }), {
    headers: {
      Authorization: `Bearer ${paymentToken}`, 'Content-Type': 'application/json',
      'Idempotency-Key': uuidv4(), traceparent,
    },
    tags: { name: 'charge' },
  });
  chargeError.add(charge.status !== 201);
  check(charge, { 'successful hold reaches durable payment': (r) => r.status === 201 });
}

export function handleSummary(data) {
  const output = __ENV.LOADTEST_SUMMARY || 'loadtest/reports/last-stampede.json';
  return { [output]: JSON.stringify(data, null, 2), stdout: summarize(data) };
}

function summarize(data) {
  const values = data.metrics?.['http_req_duration{name:acquire}']?.values || {};
  return `\n=== ADR-0010 stampede ===\n` +
    `acq_success=${JSON.stringify(data.metrics?.acq_success?.values ?? {})}\n` +
    `acq_throttled=${JSON.stringify(data.metrics?.acq_throttled?.values ?? {})}\n` +
    `acq_error=${JSON.stringify(data.metrics?.acq_error?.values ?? {})}\n` +
    `charge_error=${JSON.stringify(data.metrics?.charge_error?.values ?? {})}\n` +
    `acquisition p99=${JSON.stringify(values['p(99)'] ?? null)} ms\n` +
    `The runner must enforce exact GA=500 and assigned=200 SOLD ledger rows.\n`;
}
