import http from 'k6/http';
import { Rate } from 'k6/metrics';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

// ADR-0010 scenario 4: Redis loss must fail closed with 503, never sell from a
// stale count. Run this while the redis container is stopped.
const EDGE = __ENV.EDGE_URL || 'http://localhost:8000';
const EVENT_ID = __ENV.EVENT_ID || 'evt_redis';
const SECTION_ID = __ENV.SECTION_ID || 'ga-main';
const VUS = Number(__ENV.LOADTEST_VUS || 20);

const got201 = new Rate('hold_201');
const got503 = new Rate('hold_503');
const other = new Rate('hold_other');

export const options = {
  scenarios: {
    redis_down: {
      executor: 'constant-vus',
      vus: VUS,
      duration: '10s',
    },
  },
};

export default function () {
  const account = `redis-${__VU}-${__ITER}`;
  const adm = http.post(`${EDGE}/admission?eventId=${EVENT_ID}`, null, {
    headers: { 'X-Account-Id': account },
  });
  const token = adm.json('token');
  if (!token) {
    other.add(true);
    return;
  }
  const res = http.post(
    `${EDGE}/inventory/events/${EVENT_ID}/holds`,
    JSON.stringify({ accountId: account, sectionId: SECTION_ID, quantity: 1 }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': uuidv4(),
        'X-Admission-Token': token,
      },
    },
  );
  got201.add(res.status === 201);
  got503.add(res.status === 503);
  other.add(res.status !== 201 && res.status !== 503);
}
