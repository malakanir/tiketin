// Trace verification against a running stack (docker compose --profile apps).
// ADR-0009 evidence:
//   1. One booking produces ONE trace spanning >= 4 services and >= 8 spans
//      with no broken parent links (except the browser's synthetic parent).
//   2. A declined charge shows the payments failure and the compensating
//      inventory release in the same trace.
// Usage: node loadtest/verify-tracing.mjs
// Env: EDGE_URL (default http://localhost:8000),
//      INVENTORY_DIRECT_URL (default http://localhost:8002),
//      JAEGER_URL (default http://localhost:16686)

import { randomBytes } from 'node:crypto';

const EDGE = process.env.EDGE_URL ?? 'http://localhost:8000';
const INVENTORY_DIRECT = process.env.INVENTORY_DIRECT_URL ?? 'http://localhost:8002';
const JAEGER = process.env.JAEGER_URL ?? 'http://localhost:16686';

let failures = 0;
const results = [];
function check(name, ok, detail = '') {
  if (ok) results.push(`PASS  ${name}${detail ? ' — ' + detail : ''}`);
  else { failures++; results.push(`FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => randomBytes(n).toString('hex');

async function req(method, url, { headers = {}, body } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    if (!init.headers['Content-Type']) init.headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

// Fetch a trace from Jaeger, polling until all expected services have reported
// (each SDK exports on its own batch schedule, up to ~5 s).
async function fetchTrace(traceId, wantServices, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await fetch(`${JAEGER}/api/traces/${traceId}`);
    if (res.ok) {
      const body = await res.json();
      last = body.data?.[0] ?? null;
      if (last) {
        const services = new Set(last.spans.map((s) => serviceOf(last, s)));
        if ([...wantServices].every((s) => services.has(s))) return last;
      }
    }
    await sleep(1000);
  }
  return last;
}

function serviceOf(trace, span) {
  return trace.processes?.[span.processID]?.serviceName ?? span.process?.serviceName ?? '?';
}

function spanServices(trace) {
  return [...new Set(trace.spans.map((s) => serviceOf(trace, s)))].sort();
}

function tagValue(span, key) {
  return (span.tags ?? []).find((t) => t.key === key)?.value;
}

function parentOf(span) {
  const ref = (span.references ?? []).find((r) => r.refType === 'CHILD_OF');
  return ref?.spanID ?? '';
}

function hasTag(span, key) {
  return (span.tags ?? []).some((t) => t.key === key);
}

function summarize(trace) {
  const byService = {};
  for (const s of trace.spans) {
    const svc = serviceOf(trace, s);
    byService[svc] = (byService[svc] ?? 0) + 1;
  }
  return `${trace.spans.length} spans: ${Object.entries(byService).map(([k, v]) => `${k}=${v}`).join(', ')}`;
}

async function main() {
  // ---------------------------------------------------------------- booking
  const bookingTrace = hex(16);
  const browserParent = hex(8);
  const traceparent = `00-${bookingTrace}-${browserParent}-01`;
  const event = 'evt_trace_' + Date.now();

  await req('POST', `${INVENTORY_DIRECT}/admin/seed`, {
    body: { eventId: event, sections: [{ sectionId: 'ga-main', capacity: 2, priceMinor: 350000 }] },
  });

  const events = await req('GET', `${EDGE}/catalog/events`, { headers: { traceparent } });
  const catalogEventId = Array.isArray(events.json) ? events.json[0]?.id : null;

  let r = await req('GET', `${EDGE}/catalog/events/${catalogEventId}`, { headers: { traceparent } });
  check('booking: catalog event readable', r.status === 200, `status ${r.status}`);

  const adm = await req('POST', `${EDGE}/admission?eventId=${event}`, {
    headers: { traceparent, 'X-Account-Id': 'trace-buyer' },
  });
  check('booking: admission issued', adm.status === 200 && adm.json?.token, `status ${adm.status}`);

  const hold = await req('POST', `${EDGE}/inventory/events/${event}/holds`, {
    headers: { traceparent, 'Idempotency-Key': `trace-hold-${event}`, 'X-Admission-Token': adm.json?.token },
    body: { accountId: 'trace-buyer', sectionId: 'ga-main', quantity: 1 },
  });
  check('booking: hold created', hold.status === 201, `status ${hold.status}, ${hold.text.slice(0, 120)}`);

  const charge = await req('POST', `${EDGE}/payments/charges`, {
    headers: { traceparent, 'Idempotency-Key': `trace-charge-${event}`, Authorization: `Bearer ${adm.json.paymentToken}` },
    body: { holdId: hold.json?.holdId, amountMinor: 350000, currency: 'IDR' },
  });
  check('booking: charge succeeded (payments auto-confirms hold)', charge.status === 201, `status ${charge.status}`);

  const confirm = await req('POST', `${EDGE}/inventory/holds/${hold.json?.holdId}/confirm`, {
    headers: { traceparent, 'Idempotency-Key': `trace-confirm-${event}` },
  });
  check('booking: confirm is idempotent after auto-confirm (SOLD)',
    confirm.status === 200 && confirm.json?.state === 'SOLD', `status ${confirm.status}, state ${confirm.json?.state}`);

  const avail = await req('GET', `${EDGE}/inventory/events/${event}/availability`, { headers: { traceparent } });
  const sec = avail.json?.sections?.[0];
  check('booking: ledger shows sold=1 held=0', sec?.sold === 1 && sec?.held === 0, JSON.stringify(sec));

  const booking = await fetchTrace(bookingTrace, ['edge', 'catalog', 'inventory', 'payments']);
  check('booking trace found in Jaeger', Boolean(booking), `trace ${bookingTrace}`);
  if (booking) {
    const services = spanServices(booking);
    check('booking trace spans >= 4 services', ['edge', 'catalog', 'inventory', 'payments'].every((s) => services.includes(s)),
      services.join(', '));
    check('booking trace has >= 8 spans', booking.spans.length >= 8, summarize(booking));

    // Parent links: every reference must point at a span in this trace, except
    // the single synthetic browser span id used as parent by edge server spans.
    const spanIds = new Set(booking.spans.map((s) => s.spanID));
    const dangling = booking.spans.filter((s) => {
      const p = parentOf(s);
      return p !== '' && p !== browserParent && !spanIds.has(p);
    });
    check('booking trace has no broken parent links', dangling.length === 0,
      dangling.length ? dangling.slice(0, 3).map((s) => `${serviceOf(booking, s)}:${s.operationName}->${parentOf(s)}`).join(' | ') : 'all parents resolved');

    const withHold = booking.spans.filter((s) => hasTag(s, 'hold_id'));
    check('business attribute hold_id present on spans', withHold.length > 0,
      `${withHold.length} span(s): ${[...new Set(withHold.map((s) => serviceOf(booking, s)))].join(',')}`);
    const withEvent = booking.spans.filter((s) => hasTag(s, 'event_id'));
    check('business attribute event_id present on spans', withEvent.length > 0,
      `${withEvent.length} span(s): ${[...new Set(withEvent.map((s) => serviceOf(booking, s)))].join(',')}`);

    const edgeSpans = booking.spans.filter((s) => serviceOf(booking, s) === 'edge');
    const edgeServer = edgeSpans.filter((s) => tagValue(s, 'span.kind') === 'server');
    const edgeClient = edgeSpans.filter((s) => tagValue(s, 'span.kind') === 'client');
    check('booking trace includes edge server and proxy client spans', edgeServer.length >= 5 && edgeClient.length >= 5,
      `server=${edgeServer.length}, client=${edgeClient.length}`);

    const invConfirmFromPayments = booking.spans.find((s) => {
      if (serviceOf(booking, s) !== 'inventory' || !/\/holds\/.*\/confirm$/.test(s.operationName)) return false;
      const parent = booking.spans.find((p) => p.spanID === parentOf(s));
      return Boolean(parent && serviceOf(booking, parent) === 'payments' && tagValue(parent, 'span.kind') === 'client');
    });
    check('booking trace includes inventory confirm called by payments (parent link)',
      Boolean(invConfirmFromPayments),
      invConfirmFromPayments ? invConfirmFromPayments.operationName : 'not found');

    const chargeSpan = booking.spans.find((s) => serviceOf(booking, s) === 'payments' && tagValue(s, 'span.kind') === 'server' && ['POST /charges', 'http post /charges'].includes(s.operationName));
    check('booking trace includes payments charge span', Boolean(chargeSpan), chargeSpan ? chargeSpan.operationName : 'none');

    const catalogSpan = booking.spans.find((s) => serviceOf(booking, s) === 'catalog' && /GET \/events\/:id/.test(s.operationName));
    const catalogParent = catalogSpan && booking.spans.find((p) => p.spanID === parentOf(catalogSpan));
    check('catalog span is a child of the edge client span (traceparent across HTTP)',
      Boolean(catalogSpan && catalogParent && serviceOf(booking, catalogParent) === 'edge'),
      catalogSpan ? `parent=${catalogParent ? serviceOf(booking, catalogParent) : 'missing'}` : 'no catalog span');
  }

  // ------------------------------------------------------- declined charge
  const declineTrace = hex(16);
  const declineParent = hex(8);
  const declineTp = `00-${declineTrace}-${declineParent}-01`;
  const event2 = 'evt_decline_' + Date.now();
  const account = 'decline-trace';

  await req('POST', `${INVENTORY_DIRECT}/admin/seed`, {
    body: { eventId: event2, sections: [{ sectionId: 'ga-main', capacity: 1, priceMinor: 350000 }] },
  });
  const adm2 = await req('POST', `${EDGE}/admission?eventId=${event2}`, {
    headers: { traceparent: declineTp, 'X-Account-Id': account },
  });
  const hold2 = await req('POST', `${EDGE}/inventory/events/${event2}/holds`, {
    headers: { traceparent: declineTp, 'Idempotency-Key': `decline-hold-${event2}`, 'X-Admission-Token': adm2.json?.token },
    body: { accountId: account, sectionId: 'ga-main', quantity: 1 },
  });
  check('decline: hold created', hold2.status === 201, `status ${hold2.status}`);

  const declineAdm = await req('POST', `${EDGE}/admission?eventId=${event2}`, {
    headers: { traceparent: declineTp, 'X-Account-Id': account },
  });

  const declined = await req('POST', `${EDGE}/payments/charges`, {
    headers: { traceparent: declineTp, 'Idempotency-Key': `decline-charge-${event2}`, Authorization: `Bearer ${declineAdm.json?.paymentToken}` },
    body: { holdId: hold2.json?.holdId, amountMinor: 350000, currency: 'IDR' },
  });
  check('decline: charge returns 402 declined', declined.status === 402 && declined.json?.code === 'declined',
    `status ${declined.status}, code ${declined.json?.code}`);

  const avail2 = await req('GET', `${EDGE}/inventory/events/${event2}/availability`, { headers: { traceparent: declineTp } });
  const sec2 = avail2.json?.sections?.[0];
  check('decline: hold released promptly (available=1, held=0) without waiting for TTL',
    sec2?.available === 1 && sec2?.held === 0 && sec2?.sold === 0, JSON.stringify(sec2));

  const decline = await fetchTrace(declineTrace, ['edge', 'inventory', 'payments']);
  check('decline trace found in Jaeger', Boolean(decline), `trace ${declineTrace}`);
  if (decline) {
    const releaseSpan = decline.spans.find((s) => serviceOf(decline, s) === 'inventory' && /\/release$/.test(s.operationName));
    const chargeSpan = decline.spans.find((s) => serviceOf(decline, s) === 'payments' && tagValue(s, 'span.kind') === 'server' && ['POST /charges', 'http post /charges'].includes(s.operationName));
    check('decline trace shows compensation release in the same trace as the failed charge',
      Boolean(releaseSpan && chargeSpan), summarize(decline));
    if (releaseSpan && chargeSpan) {
      // release span must be a descendant (via payments client span) of the payments server span
      const parent = parentOf(releaseSpan);
      const client = decline.spans.find((s) => s.spanID === parent && serviceOf(decline, s) === 'payments');
      check('release span is a child of the payments client span (true parent link)',
        Boolean(client) && parentOf(client) === chargeSpan.spanID,
        `release.parent=${parent.slice(0, 8)}, client.parent=${client ? parentOf(client).slice(0, 8) : 'n/a'}, charge.span=${chargeSpan.spanID.slice(0, 8)}`);
    }
    check('decline trace carries hold_id attribute on the release span', Boolean(releaseSpan && hasTag(releaseSpan, 'hold_id')),
      releaseSpan ? 'present' : 'no release span');
  }

  console.log(results.join('\n'));
  console.log(`\n${results.length - failures}/${results.length} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
