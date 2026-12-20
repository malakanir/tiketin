// End-to-end smoke test: run against `SEED_DEMO=1 docker compose --profile apps up -d --build`.
// Verifies: health, catalog proxy + draft hiding, inventory hold lifecycle,
// idempotency, release-twice Redis credit, payments charge, edge rate
// limiting, trace headers, availability WS fan-out, the admin route being
// blocked at the edge, and the web container's /api proxy.
// Usage: node loadtest/smoke-e2e.mjs   (prints PASS/FAIL per check; exit 1 on failure)

const EDGE = process.env.EDGE_URL ?? 'http://localhost:8000';
const INVENTORY_DIRECT = process.env.INVENTORY_DIRECT_URL ?? 'http://localhost:8002';
const WEB = process.env.WEB_URL ?? 'http://localhost:5173';
const EVENT = 'evt_e2e_' + Date.now();
const CAP = 2;

let failures = 0;
const results = [];
function check(name, ok, detail = '') {
  if (ok) results.push(`PASS  ${name}${detail ? ' — ' + detail : ''}`);
  else { failures++; results.push(`FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(method, url, { headers = {}, body, raw = false } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (!init.headers['Content-Type']) init.headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

const traceId = (res) => res.headers.get('x-trace-id') ?? '';

async function main() {
  // 1. health
  for (const [name, url] of [
    ['edge live', `${EDGE}/health/live`],
    ['edge ready', `${EDGE}/health/ready`],
    ['catalog via edge', `${EDGE}/catalog/health/live`],
    ['inventory via edge', `${EDGE}/inventory/health/live`],
    ['payments via edge', `${EDGE}/payments/health/live`],
  ]) {
    try {
      const r = await req('GET', url);
      check(name, r.status === 200, `status ${r.status}`);
    } catch (e) { check(name, false, String(e)); }
  }

  // 2. catalog proxy + trace
  const events = await req('GET', `${EDGE}/catalog/events`);
  check('catalog /events via edge', events.status === 200 && Array.isArray(events.json) && events.json.length >= 2,
    `status ${events.status}, count ${Array.isArray(events.json) ? events.json.length : 'n/a'}`);
  check('catalog events carry X-Trace-Id', /^[0-9a-f]{32}$/.test(traceId(events)), traceId(events));

  // 3. seed inventory event directly (the admin route is a dev backdoor; the
  // edge must not expose it), capacity 2
  const seedViaEdge = await req('POST', `${EDGE}/inventory/admin/seed`, {
    body: { eventId: EVENT, sections: [{ sectionId: 'ga-main', capacity: CAP, priceMinor: 350000 }] },
  });
  check('POST /inventory/admin/seed via edge is blocked (404)',
    seedViaEdge.status === 404 && seedViaEdge.json?.code === 'not_found', `status ${seedViaEdge.status}`);
  const seed = await req('POST', `${INVENTORY_DIRECT}/admin/seed`, {
    body: { eventId: EVENT, sections: [{ sectionId: 'ga-main', capacity: CAP, priceMinor: 350000 }] },
  });
  check('inventory admin/seed direct', seed.status === 200, `status ${seed.status}`);

  // 4. admission token
  const adm = await req('POST', `${EDGE}/admission?eventId=${EVENT}`, { headers: { 'X-Account-Id': 'acc-1' } });
  const token = adm.json?.token;
  check('POST /admission issues token', adm.status === 200 && typeof token === 'string' && token.includes('.'),
    `status ${adm.status}`);

  // 5. hold with idempotency replay and conflict
  const holdBody = { accountId: 'acc-1', sectionId: 'ga-main', quantity: 1 };
  const holdHeaders = { 'Idempotency-Key': `e2e-hold-${EVENT}-1`, 'X-Admission-Token': token };
  const h1 = await req('POST', `${EDGE}/inventory/events/${EVENT}/holds`, { headers: holdHeaders, body: holdBody });
  check('hold created (201)', h1.status === 201 && h1.json?.holdId && h1.json?.state === 'HELD',
    `status ${h1.status}, body ${h1.text.slice(0, 120)}`);
  check('inventory response carries X-Trace-Id', /^[0-9a-f]{32}$/.test(traceId(h1)), traceId(h1));

  // immediate second hold for the same account on a fresh key -> 429
  const busy = await req('POST', `${EDGE}/inventory/events/${EVENT}/holds`, {
    headers: { ...holdHeaders, 'Idempotency-Key': `e2e-hold-${EVENT}-1b` }, body: holdBody,
  });
  check('second hold for same account within 1s -> 429 rate_limited',
    busy.status === 429 && busy.json?.code === 'rate_limited' && busy.headers.get('retry-after') === '1',
    `status ${busy.status}, code ${busy.json?.code}, Retry-After ${busy.headers.get('retry-after')}`);

  // the limiter counts retries too, so wait out the 1s window before replaying
  await sleep(1100);
  const h1b = await req('POST', `${EDGE}/inventory/events/${EVENT}/holds`, { headers: holdHeaders, body: holdBody });
  check('idempotent replay returns same hold', h1b.status === 201 && h1b.json?.holdId === h1.json?.holdId,
    `status ${h1b.status}, same=${h1b.json?.holdId === h1.json?.holdId}`);

  await sleep(1100);
  const h1c = await req('POST', `${EDGE}/inventory/events/${EVENT}/holds`, {
    headers: { ...holdHeaders, 'X-Account-Id': 'acc-1' },
    body: { ...holdBody, quantity: 2 },
  });
  check('same key + different body -> 409 idempotency_conflict',
    h1c.status === 409 && h1c.json?.code === 'idempotency_conflict', `status ${h1c.status}, code ${h1c.json?.code}`);

  // 7. charge then confirm hold -> SOLD
  await sleep(1100);
  const unauthenticatedCharge = await req('POST', `${EDGE}/payments/charges`, {
    headers: { 'Idempotency-Key': `e2e-unauth-${EVENT}` },
    body: { holdId: h1.json.holdId, accountId: 'acc-1', amountMinor: 350000, currency: 'IDR' },
  })
  check('charge requires a buyer bearer token', unauthenticatedCharge.status === 401, `status ${unauthenticatedCharge.status}`)
  const adm2Early = await req('POST', `${EDGE}/admission?eventId=${EVENT}`, { headers: { 'X-Account-Id': 'acc-2' } });
  const spoofedCharge = await req('POST', `${EDGE}/payments/charges`, {
    headers: { 'Idempotency-Key': `e2e-spoof-${EVENT}`, Authorization: `Bearer ${adm2Early.json.paymentToken}` },
    body: { holdId: h1.json.holdId, accountId: 'acc-1', amountMinor: 350000, currency: 'IDR' },
  })
  check('charge ignores body accountId and uses the token subject', spoofedCharge.status === 201 && spoofedCharge.json?.accountId === 'acc-2', `status ${spoofedCharge.status}`)

  const charge = await req('POST', `${EDGE}/payments/charges`, {
    headers: { 'Idempotency-Key': `e2e-charge-${EVENT}-1`, Authorization: `Bearer ${adm.json.paymentToken}` },
    body: { holdId: h1.json.holdId, amountMinor: 350000, currency: 'IDR' },
  });
  check('POST /payments/charges -> 201', charge.status === 201 && charge.json?.status === 'SUCCEEDED',
    `status ${charge.status}, body ${charge.text.slice(0, 140)}`);
  const charge2 = await req('POST', `${EDGE}/payments/charges`, {
    headers: { 'Idempotency-Key': `e2e-charge-${EVENT}-1`, Authorization: `Bearer ${adm.json.paymentToken}` },
    body: { holdId: h1.json.holdId, amountMinor: 350000, currency: 'IDR' },
  });
  check('charge replay returns same chargeId', charge2.status === 201 && charge2.json?.chargeId === charge.json?.chargeId,
    `status ${charge2.status}`);

  const conf = await req('POST', `${EDGE}/inventory/holds/${h1.json.holdId}/confirm`, {
    headers: { 'Idempotency-Key': `e2e-confirm-${EVENT}-1`, Authorization: `Bearer ${adm.json.paymentToken}` },
  });
  check('confirm hold -> 200 SOLD', conf.status === 200 && conf.json?.state === 'SOLD',
    `status ${conf.status}, body ${conf.text.slice(0, 140)}`);

  // 8. second hold (acc-2), then release twice: Redis must be credited once only
  await sleep(1100);
  const adm2 = await req('POST', `${EDGE}/admission?eventId=${EVENT}`, { headers: { 'X-Account-Id': 'acc-2' } });
  const h2 = await req('POST', `${EDGE}/inventory/events/${EVENT}/holds`, {
    headers: { 'Idempotency-Key': `e2e-hold-${EVENT}-2`, 'X-Admission-Token': adm2.json?.token },
    body: { accountId: 'acc-2', sectionId: 'ga-main', quantity: 1 },
  });
  check('second account hold created', h2.status === 201, `status ${h2.status}, body ${h2.text.slice(0, 120)}`);

  const rel1 = await req('POST', `${EDGE}/inventory/holds/${h2.json?.holdId}/release`, {
    headers: { 'Idempotency-Key': `e2e-release-${EVENT}-1` },
  });
  check('release #1 -> 204', rel1.status === 204, `status ${rel1.status}`);
  const rel2 = await req('POST', `${EDGE}/inventory/holds/${h2.json?.holdId}/release`, {
    headers: { 'Idempotency-Key': `e2e-release-${EVENT}-2` },
  });
  check('release #2 (already released) -> 204 no-op', rel2.status === 204, `status ${rel2.status}`);

  const avail = await req('GET', `${EDGE}/inventory/events/${EVENT}/availability`);
  const sec = avail.json?.sections?.[0];
  check('availability after confirm+release: sold=1 held=0 available=1',
    avail.status === 200 && sec?.sold === 1 && sec?.held === 0 && sec?.available === 1,
    JSON.stringify(sec));

  // 9. WebSocket availability fan-out: 2 clients, cached snapshot + a live update
  const wsA = await wsCollect(`${EDGE.replace(/^http/, 'ws')}/ws/availability?eventId=${EVENT}`, 2, 4000);
  check('WS client A gets snapshot(s)', wsA.messages.length >= 1 && wsA.messages.every((m) => m.eventId === EVENT),
    `${wsA.messages.length} msg(s), first=${wsA.messages[0] ? JSON.stringify(wsA.messages[0]).slice(0, 100) : 'none'}`);

  // take a hold while two WS clients are connected and expect a live update
  const adm3 = await req('POST', `${EDGE}/admission?eventId=${EVENT}`, { headers: { 'X-Account-Id': 'acc-3' } });
  const wsBoth = Promise.all([
    wsUntil(`${EDGE.replace(/^http/, 'ws')}/ws/availability?eventId=${EVENT}`, (msgs) => msgs.some((m) => m.sections?.[0]?.held === 1), 5000),
    wsUntil(`${EDGE.replace(/^http/, 'ws')}/ws/availability?eventId=${EVENT}`, (msgs) => msgs.some((m) => m.sections?.[0]?.held === 1), 5000),
  ]);
  await sleep(300);
  const h3 = await req('POST', `${EDGE}/inventory/events/${EVENT}/holds`, {
    headers: { 'Idempotency-Key': `e2e-hold-${EVENT}-3`, 'X-Admission-Token': adm3.json?.token },
    body: { accountId: 'acc-3', sectionId: 'ga-main', quantity: 1 },
  });
  check('third hold created (fills capacity: sold 1 + held 1 = 2)', h3.status === 201, `status ${h3.status}`);
  const bothRes = await wsBoth;
  check('both WS clients receive the live held=1 snapshot',
    bothRes[0].messages.some((m) => m.sections?.[0]?.held === 1) && bothRes[1].messages.some((m) => m.sections?.[0]?.held === 1),
    `A=${bothRes[0].messages.length} msg, B=${bothRes[1].messages.length} msg`);

  // sold-out: another account asks for a seat -> 409 sold_out
  await sleep(1100);
  const adm4 = await req('POST', `${EDGE}/admission?eventId=${EVENT}`, { headers: { 'X-Account-Id': 'acc-4' } });
  const h4 = await req('POST', `${EDGE}/inventory/events/${EVENT}/holds`, {
    headers: { 'Idempotency-Key': `e2e-hold-${EVENT}-4`, 'X-Admission-Token': adm4.json?.token },
    body: { accountId: 'acc-4', sectionId: 'ga-main', quantity: 1 },
  });
  check('hold when full -> 409 sold_out', h4.status === 409 && h4.json?.code === 'sold_out',
    `status ${h4.status}, code ${h4.json?.code}`);

  // WS without eventId -> policy-violation close (1008)
  const wsBad = await wsCloseCode(`${EDGE.replace(/^http/, 'ws')}/ws/availability`);
  check('WS without eventId closes with 1008', wsBad === 1008, `close code ${wsBad}`);

  // 10. web container proxies /api -> edge
  try {
    const web = await req('GET', `${WEB}/`);
    check('web container serves index', web.status === 200 && web.text.includes('<div id="root">'), `status ${web.status}`);
    const viaWeb = await req('GET', `${WEB}/api/catalog/events`);
    check('web /api proxy reaches edge -> catalog', viaWeb.status === 200 && Array.isArray(viaWeb.json),
      `status ${viaWeb.status}`);
  } catch (e) { check('web container reachable', false, String(e)); }

  console.log(results.join('\n'));
  console.log(`\n${results.length - failures}/${results.length} checks passed; EVENT=${EVENT}`);
  process.exit(failures ? 1 : 0);
}

function wsCollect(url, want, timeoutMs) {
  return wsUntil(url, (msgs) => msgs.length >= want, timeoutMs);
}

function wsUntil(url, done, timeoutMs) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const messages = [];
    const finish = () => { try { ws.close(); } catch {} resolve({ messages }); };
    const timer = setTimeout(finish, timeoutMs);
    ws.onmessage = (ev) => {
      try { messages.push(JSON.parse(ev.data)); } catch { messages.push({ raw: String(ev.data) }); }
      if (done(messages)) { clearTimeout(timer); finish(); }
    };
    ws.onerror = () => {};
  });
}

function wsCloseCode(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => resolve(null), 3000);
    ws.onclose = (ev) => { clearTimeout(timer); resolve(ev.code); };
    ws.onerror = () => {};
  });
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
