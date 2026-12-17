import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

// ADR-0010 scenario 2: hold expiry reclamation.
// Point INV_URL at an inventory instance with a short HOLD_TTL_SECONDS.
// Edge is still used for admission tokens (same ADMISSION_TOKEN_SECRET).
const EDGE = __ENV.EDGE_URL || 'http://localhost:8000';
const INV = __ENV.INV_URL || 'http://localhost:8002';
const EVENT_ID = __ENV.EVENT_ID || 'evt_expiry';
const SECTION_ID = __ENV.SECTION_ID || 'ga-main';
const VUS = Number(__ENV.LOADTEST_VUS || 200);

const created = new Counter('holds_created');
const failed = new Counter('holds_failed');

export const options = {
  scenarios: {
    acquire: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: 1,
      maxDuration: '60s',
    },
  },
};

export default function () {
  const account = `expiry-${__VU}`;
  const adm = http.post(`${EDGE}/admission?eventId=${EVENT_ID}`, null, {
    headers: { 'X-Account-Id': account },
  });
  const token = adm.json('token');
  if (!token) {
    failed.add(1);
    return;
  }
  const res = http.post(
    `${INV}/events/${EVENT_ID}/holds`,
    JSON.stringify({ accountId: account, sectionId: SECTION_ID, quantity: 1 }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': uuidv4(),
        'X-Admission-Token': token,
      },
    },
  );
  if (res.status === 201) created.add(1);
  else failed.add(1);
  check(res, { '201': (r) => r.status === 201 });
}
