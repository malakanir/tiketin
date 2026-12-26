// ADR-0004 crash recovery for the committed charge -> inventory saga.
// This is intentionally a kill test, not a TTL test or a compatibility mock.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const inventory = process.env.INVENTORY_DIRECT_URL ?? 'http://localhost:8002';
const edge = process.env.EDGE_URL ?? 'http://localhost:8000';
const payments = process.env.PAYMENTS_DIRECT_URL ?? 'http://localhost:8003';
const run = `${Date.now()}`;
const eventId = process.env.DURABLE_SAGA_EVENT ?? `durable_saga_${run}`;
const checks = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const docker = (...args) => execFileSync('docker', ['compose', ...args], { encoding: 'utf8' }).trim();
function check(name, condition, detail = '') {
  checks.push({ name, condition });
  console.log(`${condition ? 'PASS' : 'FAIL'}: ${name}${detail ? ` — ${detail}` : ''}`);
}
async function request(method, url, headers = {}, body) {
  const response = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { text }; }
  return { status: response.status, json, headers: response.headers, text };
}
async function sql(query) {
  return JSON.parse(docker('exec', '-T', 'postgres', 'psql', '-U', 'sro', '-d', 'inventory', '-Atc',
    `SELECT coalesce((${query}), 'null'::json)`));
}
async function paymentSql(query) {
  return JSON.parse(docker('exec', '-T', 'postgres', 'psql', '-U', 'sro', '-d', 'payments', '-Atc',
    `SELECT coalesce((${query}), 'null'::json)`));
}
async function acquire(account, suffix) {
  const admission = await request('POST', `${edge}/admission?eventId=${eventId}`, { 'X-Account-Id': account });
  assert.equal(admission.status, 200, admission.text);
  const result = await request('POST', `${inventory}/events/${eventId}/holds`,
    { 'Content-Type': 'application/json', 'Idempotency-Key': `durable-hold-${run}-${suffix}`, 'X-Admission-Token': admission.json.token },
    { accountId: account, sectionId: 'ga-main', quantity: 1 });
  assert.equal(result.status, 201, JSON.stringify(result.json));
  return result.json;
}
async function waitFor(predicate, timeoutMs, description) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const result = await predicate();
    if (result) return result;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description} after ${timeoutMs}ms`);
}
async function untilReady() {
  try {
    const response = await request('GET', `${payments}/health/ready`);
    if (response.status === 200) return true;
  } catch {}
  return false;
}
async function charge(account, hold, suffix) {
  const admission = await request('POST', `${edge}/admission?eventId=${eventId}`, { 'X-Account-Id': account });
  assert.equal(admission.status, 200, admission.text);
  const result = await request('POST', `${payments}/charges`, {
    Authorization: `Bearer ${admission.json.paymentToken}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': `durable-charge-${run}-${suffix}`,
    traceparent: `00-${crypto.randomUUID().replaceAll('-', '')}-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}-01`,
  }, { holdId: hold.holdId, amountMinor: 250000, currency: 'IDR' });
  assert.ok([201, 402].includes(result.status), result.text);
  assert.ok(result.json.chargeId || suffix === 'declined', result.text);
  // A declined charge does not include the successful payment identifier in
  // its response; its deterministic recovery operation is found by hold.
  return result;
}
async function recoverCase(declined) {
  const account = declined ? `decline-${run}` : `durable-${run}`;
  const hold = await acquire(account, declined ? 'declined' : 'succeeded');
  const capacityBefore = await sql(`SELECT json_agg(x) FROM (SELECT capacity, sold, held FROM section_capacity WHERE event_id='${eventId}') x`);
  docker('stop', 'inventory');
  const result = await charge(account, hold, declined ? 'declined' : 'succeeded');
  docker('stop', 'payments');
  const operation = await waitFor(() => paymentSql(`SELECT json_agg(x) FROM (SELECT charge_id, completed_at FROM inventory_saga_operations WHERE hold_id='${hold.holdId}') x`), 5000, 'durable operation persist');
  check(`${declined ? 'decline' : 'success'} commits a PENDING recovery operation`,
    Array.isArray(operation) && operation.length === 1 && operation[0].completed_at === null, JSON.stringify(operation));
  assert.ok(operation?.[0]?.charge_id, 'operation must survive payments shutdown');
  const chargeId = operation[0].charge_id;

  docker('start', 'inventory');
  docker('start', 'payments');
  await waitFor(untilReady, 30000, 'payments readiness');
  const state = await waitFor(async () => {
    const rows = await sql(`SELECT json_agg(x) FROM (SELECT state FROM holds WHERE hold_id='${hold.holdId}') x`);
    if (rows?.[0]?.state === (declined ? 'RELEASED' : 'SOLD')) return rows[0];
    return null;
  }, 20000, `inventory ${declined ? 'release' : 'confirmation'}`);
  check(`${declined ? 'decline' : 'success'} recovers to ${state.state}`, true);
  const operations = await paymentSql(`SELECT json_agg(x) FROM (SELECT attempts, completed_at IS NOT NULL AS completed FROM inventory_saga_operations WHERE charge_id='${chargeId}') x`);
  check('recovery operation is recorded completed', operations?.length === 1 && operations[0].completed === true, JSON.stringify(operations));
  const charges = await paymentSql(`SELECT json_agg(x) FROM (SELECT charge_id, status FROM charges WHERE charge_id='${chargeId}') x`);
  check('charged exactly once, with replay-safe status', declined ? charges === null : charges?.length === 1 && charges[0].status === 'SUCCEEDED', JSON.stringify(charges));
  const capacity = await sql(`SELECT json_agg(x) FROM (SELECT capacity, sold, held FROM section_capacity WHERE event_id='${eventId}') x`);
  if (declined) check('decline restores the capacity exactly', JSON.stringify(capacity) === JSON.stringify(capacityBefore), `${JSON.stringify(capacityBefore)} -> ${JSON.stringify(capacity)}`);
  else check('success confirms without double allocation', capacity[0].sold === 1 && capacity[0].held === 0, JSON.stringify(capacity));
}

try {
  const seeded = await request('POST', `${inventory}/admin/seed`, { 'Content-Type': 'application/json' },
    { eventId: `durable_saga_${run}`, sections: [{ sectionId: 'ga-main', capacity: 2, priceMinor: 250000 }] });
  assert.equal(seeded.status, 200, seeded.text);
  const seeded2 = await acquire(`relay-outbox-${run}`, 'outbox');
  const pending = await request('POST', `${payments}/charges`, { 'Content-Type': 'application/json', 'Idempotency-Key': `outbox-pending-${run}` },
    { holdId: seeded2.holdId, amountMinor: 250000, currency: 'IDR' });
  check('charge without a bearer remains unauthorized (fixture retains identity controls)', pending.status === 401, `status ${pending.status}`);
  const cleanup = await request('POST', `${inventory}/holds/${seeded2.holdId}/release`, { 'Idempotency-Key': `durable-fixture-release-${run}` });
  assert.equal(cleanup.status, 204, cleanup.text);
  await recoverCase(false);
  await recoverCase(true);
  console.log('INFO: restart/consumer replay has a separate event harness; this script tests saga recovery only.');
} catch (error) {
  check('crash harness completes all assertions', false, error.stack || String(error));
} finally {
  for (const service of ['inventory', 'payments']) {
    try { docker('start', service); } catch {}
  }
  try { await waitFor(untilReady, 20000, 'cleanup payments readiness'); } catch {}
}
if (checks.some((check) => !check.condition)) process.exitCode = 1;
console.log(`${checks.filter((check) => check.condition).length}/${checks.length} checks passed`);
