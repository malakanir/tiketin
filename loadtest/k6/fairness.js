import http from 'k6/http';
import { Counter } from 'k6/metrics';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

// ADR-0010 scenario 5: one honest client vs a 100-account bot fleet that
// shares one payment instrument. Edge rate-limits per account and per
// X-Payment-Instrument (ADR-0006, ADR-0007). The number is published rather
// than hidden, even if it fails.
const EDGE = __ENV.EDGE_URL || 'http://localhost:8000';
const EVENT_ID = __ENV.EVENT_ID || 'evt_fair';
const SECTION_ID = __ENV.SECTION_ID || 'ga-main';

const honestHolds = new Counter('honest_holds_201');
const botHolds = new Counter('bot_holds_201');
const honestTries = new Counter('honest_tries');
const botTries = new Counter('bot_tries');

export const options = {
  scenarios: {
    honest: {
      executor: 'constant-vus',
      exec: 'honest',
      vus: 1,
      duration: '15s',
    },
    bot_fleet: {
      executor: 'constant-vus',
      exec: 'bot',
      vus: 100,
      duration: '15s',
    },
  },
};

function acquire(account, instrument) {
  const adm = http.post(`${EDGE}/admission?eventId=${EVENT_ID}`, null, {
    headers: { 'X-Account-Id': account },
  });
  const token = adm.json('token');
  if (!token) return 0;
  const res = http.post(
    `${EDGE}/inventory/events/${EVENT_ID}/holds`,
    JSON.stringify({ accountId: account, sectionId: SECTION_ID, quantity: 1 }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': uuidv4(),
        'X-Admission-Token': token,
        'X-Payment-Instrument': instrument,
      },
    },
  );
  return res.status === 201 ? 1 : 0;
}

export function honest() {
  honestTries.add(1);
  honestHolds.add(acquire('honest-1', 'honest-instrument-1'));
}

export function bot() {
  botTries.add(1);
  botHolds.add(acquire(`bot-${__VU}`, 'bot-fleet-instrument-1'));
}
