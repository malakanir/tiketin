// Security regression suite for ADR-0008, run against the composed stack:
//   node security/run-security-tests.mjs
// Every check is named security_* so it shows up in the test report.
//
// Covers controls 1, 2, 3, 4, 5 and 6:
//   1. short-lived service-scoped tokens, refresh rotation + reuse detection,
//      immediate revocation when an account is disabled
//   2. tokens from one service/mechanism are rejected by another
//   3. non-enumerable UUIDv7 ids; drafts are 404 for everyone, not 403
//   4. valid-but-unauthorised private reads return 403 AND leave an audit row
//   5. enumeration bursts and staff impossible-travel produce durable alerts
//   6. sampled service logs contain no bearer/refresh/admin secrets
//
// Env: EDGE_URL (http://localhost:8000), PAYMENTS_ADMIN_KEY (dev-admin-key),
//      PROMOTER_API_KEY (dev-promoter-key), POSTGRES_USER (sro).

import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const EDGE = process.env.EDGE_URL ?? 'http://localhost:8000';
const ADMIN_KEY = process.env.PAYMENTS_ADMIN_KEY ?? 'dev-admin-key';
const PROMOTER_KEY = process.env.PROMOTER_API_KEY ?? 'dev-promoter-key';
const PG_USER = process.env.POSTGRES_USER ?? 'sro';
const TS = Date.now();
const P1 = `sec-prom-${TS}`;
const P2 = `sec-prom-b-${TS}`;

let failures = 0;
let passed = 0;
let skipped = 0;
const lines = [];
function check(name, ok, detail = '') {
  if (ok) { passed++; lines.push(`PASS  ${name}${detail ? ' — ' + detail : ''}`); }
  else { failures++; lines.push(`FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}
function skip(name, detail = '') { skipped++; lines.push(`SKIP  ${name}${detail ? ' — ' + detail : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  return { status: res.status, json, text, headers: res.headers };
}

const issuedSecrets = [];
function track(tokens) {
  for (const t of Array.isArray(tokens) ? tokens : [tokens]) {
    if (t?.accessToken) issuedSecrets.push(t.accessToken);
    if (t?.refreshToken) issuedSecrets.push(t.refreshToken);
  }
  return tokens;
}

async function createAccount(body) {
  const r = await req('POST', `${EDGE}/payments/accounts`, { headers: { 'X-Admin-Key': ADMIN_KEY }, body });
  if (r.status !== 201) throw new Error(`createAccount ${body.accountId ?? body.role} -> ${r.status} ${r.text}`);
  return r.json;
}

async function tokenFor(accountId) {
  const r = await req('POST', `${EDGE}/payments/auth/token`, { body: { accountId } });
  if (r.status !== 200) throw new Error(`tokenFor ${accountId} -> ${r.status} ${r.text}`);
  return track(r.json);
}

function bearer(token) { return { Authorization: `Bearer ${token}` }; }

async function alertsFor(accountId) {
  const r = await req('GET', `${EDGE}/payments/security/alerts?accountId=${encodeURIComponent(accountId)}`, {
    headers: { 'X-Admin-Key': ADMIN_KEY },
  });
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`alertsFor ${accountId} -> ${r.status} ${r.text}`);
  return r.json;
}

async function waitForAlert(accountId, rule, timeoutMs = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const alert = (await alertsFor(accountId)).find((row) => row.rule === rule);
    if (alert) return { alert, elapsedMs: Date.now() - started };
    await sleep(250);
  }
  return { alert: null, elapsedMs: Date.now() - started };
}

function jwtParts(token) {
  const [h, p] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(p, 'base64url').toString('utf8')),
  };
}

async function main() {
  // ------------------------------------------------------------- fixtures
  const acc = {
    promoterA: `sec-prom-a-${TS}`,
    promoterB: `sec-prom-b-${TS}`,
    buyerA: `sec-buyer-a-${TS}`,
    buyerB: `sec-buyer-b-${TS}`,
    admin: `sec-admin-${TS}`,
    burst: `sec-burst-${TS}`,
    quiet: `sec-quiet-${TS}`,
    staff: `sec-staff-${TS}`,
  };
  await createAccount({ accountId: acc.promoterA, role: 'promoter', promoterId: P1 });
  await createAccount({ accountId: acc.promoterB, role: 'promoter', promoterId: P2 });
  await createAccount({ accountId: acc.buyerA, role: 'buyer' });
  await createAccount({ accountId: acc.buyerB, role: 'buyer' });
  await createAccount({ accountId: acc.admin, role: 'admin' });
  await createAccount({ accountId: acc.burst, role: 'buyer' });
  await createAccount({ accountId: acc.quiet, role: 'buyer' });
  await createAccount({ accountId: acc.staff, role: 'admin' });
  check('security_setup_accounts_created_with_admin_key', true, `promoters ${P1}, ${P2}`);

  // ------------------------------------- control 1: token shape and TTL
  {
    const t = await tokenFor(acc.promoterA);
    const { header, payload } = jwtParts(t.accessToken);
    check('security_control1_access_token_is_short_lived',
      header.alg === 'HS256' && t.expiresIn === 900 && payload.exp - payload.iat === 900,
      `alg=${header.alg}, expiresIn=${t.expiresIn}, iat=${payload.iat}, exp=${payload.exp}`);
    check('security_control1_access_token_is_service_scoped',
      payload.iss === 'ticketing-payments' && payload.aud === 'payments' && payload.svc === 'payments'
        && payload.sub === acc.promoterA && payload.role === 'promoter' && payload.promoter_id === P1
        && typeof payload.ver === 'number' && typeof payload.jti === 'string',
      `iss=${payload.iss}, aud=${payload.aud}, svc=${payload.svc}, role=${payload.role}`);

    const ok = await req('GET', `${EDGE}/payments/promoters/${P1}/settlements`, { headers: bearer(t.accessToken) });
    check('security_control1_scoped_token_authorises_its_own_resource', ok.status === 200, `status ${ok.status}`);
    const noToken = await req('GET', `${EDGE}/payments/promoters/${P1}/settlements`);
    check('security_control1_private_endpoint_without_token_is_401', noToken.status === 401 && noToken.json?.code === 'unauthorized',
      `status ${noToken.status}, code ${noToken.json?.code}`);

    const [h, p, sig] = t.accessToken.split('.');
    const tampered = `${h}.${p}.${(sig[0] === 'A' ? 'B' : 'A') + sig.slice(1)}`;
    const bad = await req('GET', `${EDGE}/payments/promoters/${P1}/settlements`, { headers: bearer(tampered) });
    check('security_control1_tampered_signature_is_401', bad.status === 401, `status ${bad.status}`);

    const algNoneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const forged = `${algNoneHeader}.${p}.`;
    const none = await req('GET', `${EDGE}/payments/promoters/${P1}/settlements`, { headers: bearer(forged) });
    check('security_control1_alg_none_token_is_401', none.status === 401, `status ${none.status}`);
  }

  // --------------------------- control 1: refresh rotation + reuse detection
  {
    const r1 = await tokenFor(acc.promoterB);
    const rot = await req('POST', `${EDGE}/payments/auth/refresh`, { body: { refreshToken: r1.refreshToken } });
    track(rot.json ?? {});
    check('security_control1_refresh_rotates_tokens',
      rot.status === 200 && rot.json?.refreshToken && rot.json.refreshToken !== r1.refreshToken
        && rot.json?.accessToken && rot.json.accessToken !== r1.accessToken,
      `status ${rot.status}`);

    const reuse = await req('POST', `${EDGE}/payments/auth/refresh`, { body: { refreshToken: r1.refreshToken } });
    check('security_control1_reused_refresh_token_is_rejected', reuse.status === 401, `status ${reuse.status}`);

    const family = await req('POST', `${EDGE}/payments/auth/refresh`, { body: { refreshToken: rot.json?.refreshToken } });
    check('security_control1_refresh_reuse_revokes_the_family', family.status === 401,
      `rotated token status ${family.status}`);
  }

  // ------------------------- control 1: disable revokes tokens immediately
  {
    const t = await tokenFor(acc.promoterA);
    const before = await req('GET', `${EDGE}/payments/promoters/${P1}/settlements`, { headers: bearer(t.accessToken) });
    check('security_control1_token_valid_before_disable', before.status === 200, `status ${before.status}`);

    const disabled = await req('POST', `${EDGE}/payments/accounts/${acc.promoterA}/disable`, { headers: { 'X-Admin-Key': ADMIN_KEY } });
    check('security_control1_disable_account_succeeds', disabled.status === 200 && disabled.json?.disabled === true,
      `status ${disabled.status}, tokenVersion ${disabled.json?.tokenVersion}`);

    const after = await req('GET', `${EDGE}/payments/promoters/${P1}/settlements`, { headers: bearer(t.accessToken) });
    check('security_control1_disabled_account_access_token_fails_immediately', after.status === 401,
      `status ${after.status}`);

    const reissue = await req('POST', `${EDGE}/payments/auth/token`, { body: { accountId: acc.promoterA } });
    check('security_control1_disabled_account_cannot_get_new_tokens',
      reissue.status === 403 && reissue.json?.code === 'account_disabled', `status ${reissue.status}, code ${reissue.json?.code}`);

    const refresh = await req('POST', `${EDGE}/payments/auth/refresh`, { body: { refreshToken: t.refreshToken } });
    check('security_control1_disabled_account_refresh_token_fails', refresh.status === 401, `status ${refresh.status}`);
  }

  // ----------------------------- control 2: cross-service token rejection
  {
    const eventId = `evt_sec_${TS}`;
    const admBuyerA = await req('POST', `${EDGE}/admission?eventId=${eventId}`, { headers: { 'X-Account-Id': acc.buyerA } });
    const admToken = admBuyerA.json?.token;

    // Payments/catalog-style JWT presented as an admission token.
    const buyerTokens = await tokenFor(acc.buyerA);
    const jwtAsAdmission = await req('POST', `${EDGE}/inventory/events/${eventId}/holds`, {
      headers: { 'Idempotency-Key': `sec-xsvc-${TS}-1`, 'X-Admission-Token': buyerTokens.accessToken },
      body: { accountId: acc.buyerA, sectionId: 'ga-main', quantity: 1 },
    });
    check('security_control2_payments_token_rejected_as_inventory_admission_token',
      jwtAsAdmission.status === 429 && jwtAsAdmission.json?.code === 'admission_required',
      `status ${jwtAsAdmission.status}, code ${jwtAsAdmission.json?.code}`);

    // Admission token presented as a payments bearer token.
    const admAsBearer = await req('GET', `${EDGE}/payments/promoters/${P2}/settlements`, { headers: bearer(admToken) });
    check('security_control2_admission_token_rejected_as_payments_bearer_token', admAsBearer.status === 401,
      `status ${admAsBearer.status}`);

    // Admission token bound to another event.
    const otherEvent = await req('POST', `${EDGE}/admission?eventId=evt_other_${TS}`, { headers: { 'X-Account-Id': acc.buyerA } });
    const wrongEvent = await req('POST', `${EDGE}/inventory/events/${eventId}/holds`, {
      headers: { 'Idempotency-Key': `sec-xsvc-${TS}-2`, 'X-Admission-Token': otherEvent.json?.token },
      body: { accountId: acc.buyerA, sectionId: 'ga-main', quantity: 1 },
    });
    check('security_control2_admission_token_rejected_for_another_event',
      wrongEvent.status === 429 && wrongEvent.json?.code === 'admission_required', `status ${wrongEvent.status}`);

    // Admission token bound to another account.
    const wrongAccount = await req('POST', `${EDGE}/inventory/events/${eventId}/holds`, {
      headers: { 'Idempotency-Key': `sec-xsvc-${TS}-3`, 'X-Admission-Token': admToken },
      body: { accountId: acc.buyerB, sectionId: 'ga-main', quantity: 1 },
    });
    check('security_control2_admission_token_rejected_for_another_account',
      wrongAccount.status === 429 && wrongAccount.json?.code === 'admission_required', `status ${wrongAccount.status}`);

    const noAdmin = await req('POST', `${EDGE}/payments/accounts`, { body: { role: 'buyer' } });
    check('security_control2_account_bootstrap_requires_admin', noAdmin.status === 401, `status ${noAdmin.status}`);
  }

  // ----------------------- control 3: enumeration, drafts, UUIDv7 ids 404
  {
    const unknown = randomUUID();
    const unknownRes = await req('GET', `${EDGE}/catalog/events/${unknown}`, { headers: bearer('irrelevant') });
    check('security_control3_unknown_event_is_404_even_with_a_token', unknownRes.status === 404,
      `status ${unknownRes.status}`);

    let venueId = null;
    try {
      venueId = execFileSync('docker', ['exec', 'ticketing-engine-postgres-1', 'psql', '-U', PG_USER, '-d', 'catalog', '-tAc',
        'SELECT id FROM events_venue LIMIT 1'], { encoding: 'utf8' }).trim();
    } catch { /* docker/psql unavailable */ }

    if (!venueId) {
      skip('security_control3_draft_is_404_and_not_enumerable', 'could not read a venue id via docker exec');
    } else {
      const now = Date.now();
      const draft = await req('POST', `${EDGE}/catalog/promoter/events`, {
        headers: { 'X-Promoter-Key': PROMOTER_KEY },
        body: {
          title: `Security Draft ${TS}`,
          venueId,
          startsAt: new Date(now + 30 * 86400_000).toISOString(),
          onSaleAt: new Date(now + 3600_000).toISOString(),
          sections: [{ name: 'GA', mode: 'GA', capacity: 10, priceMinor: 100_000 }],
        },
      });
      const draftId = draft.json?.id;
      check('security_control3_draft_id_is_uuidv7', Boolean(draftId) && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(draftId),
        `status ${draft.status}, id ${draftId}`);

      if (draftId) {
        // Warm up both paths, then alternate requests to compare average latency.
        await req('GET', `${EDGE}/catalog/events/${draftId}`);
        await req('GET', `${EDGE}/catalog/events/${randomUUID()}`);
        const draftTimes = [];
        const unknownTimes = [];
        let draftNon404 = 0;
        let unknownNon404 = 0;
        const samples = 80;
        for (let i = 0; i < samples; i++) {
          let t0 = performance.now();
          const d = await req('GET', `${EDGE}/catalog/events/${draftId}`);
          draftTimes.push(performance.now() - t0);
          if (d.status !== 404) draftNon404++;
          t0 = performance.now();
          const u = await req('GET', `${EDGE}/catalog/events/${randomUUID()}`);
          unknownTimes.push(performance.now() - t0);
          if (u.status !== 404) unknownNon404++;
        }
        const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
        const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
        const medDraft = median(draftTimes);
        const medUnknown = median(unknownTimes);
        const diffMs = Math.abs(medDraft - medUnknown);
        check('security_control3_draft_is_404_to_every_caller', draftNon404 === 0 && unknownNon404 === 0,
          `draft non-404=${draftNon404}, unknown non-404=${unknownNon404} over ${samples} samples each`);
        check('security_control3_404_timing_is_uniform_under_5ms', diffMs < 5,
          `median draft ${medDraft.toFixed(2)} ms, median unknown ${medUnknown.toFixed(2)} ms, diff ${diffMs.toFixed(2)} ms (mean ${avg(draftTimes).toFixed(1)}/${avg(unknownTimes).toFixed(1)})`);
      }
    }

    // Sequential/guessable ids are not present in the catalog.
    let all404 = true;
    for (let i = 0; i < 50 && all404; i++) {
      const guess = randomUUID();
      const r = await req('GET', `${EDGE}/catalog/events/${guess}`);
      if (r.status !== 404) all404 = false;
    }
    check('security_control3_guessed_ids_all_404', all404, '50 random UUIDs');
  }

  // ------------------- control 4: unauthorised private read -> 403 + audit
  {
    const buyerATokens = await tokenFor(acc.buyerA);
    const buyerBTokens = await tokenFor(acc.buyerB);
    const promoterBTokens = await tokenFor(acc.promoterB);
    const promoterBFresh = promoterBTokens; // family reuse test above used promoterB; fresh login is valid
    const adminTokens = await tokenFor(acc.admin);

    const charge = await req('POST', `${EDGE}/payments/charges`, {
      headers: { ...bearer(buyerBTokens.accessToken), 'Idempotency-Key': `sec-charge-${TS}` },
      body: { holdId: `hold-sec-${TS}`, accountId: acc.buyerB, amountMinor: 125_000, currency: 'IDR' },
    });
    const chargeId = charge.json?.chargeId;
    check('security_control4_fixture_charge_created', charge.status === 201 && Boolean(chargeId), `status ${charge.status}`);

    // Valid token, not the owner -> 403.
    const forbidden = await req('GET', `${EDGE}/payments/audit/${chargeId}`, { headers: bearer(buyerATokens.accessToken) });
    check('security_control4_unauthorised_private_read_is_403',
      forbidden.status === 403 && forbidden.json?.code === 'forbidden', `status ${forbidden.status}, code ${forbidden.json?.code}`);

    // Owner reads the audit trail and sees the forbidden attempt recorded.
    const ownerRead = await req('GET', `${EDGE}/payments/audit/${chargeId}`, { headers: bearer(buyerBTokens.accessToken) });
    const rows = Array.isArray(ownerRead.json) ? ownerRead.json : [];
    check('security_control4_owner_read_writes_audit_row_and_returns_trail',
      ownerRead.status === 200
        && rows.some((r) => r.actorId === acc.buyerA && r.action === 'audit.read' && r.outcome === 'forbidden')
        && rows.some((r) => r.action === 'audit.read' && r.outcome === 'allowed')
        && rows.some((r) => r.action === 'charge' && r.outcome === 'succeeded'),
      `status ${ownerRead.status}, rows=${rows.length}: ${rows.map((r) => `${r.actorId}:${r.action}:${r.outcome}`).join(' | ')}`);

    // Refund of someone else's charge: 403 + audit row.
    const badRefund = await req('POST', `${EDGE}/payments/refunds`, {
      headers: { ...bearer(buyerATokens.accessToken), 'Idempotency-Key': `sec-refund-${TS}-1` },
      body: { chargeId, reason: 'not mine' },
    });
    check('security_control4_refund_of_someone_elses_charge_is_403_with_valid_token',
      badRefund.status === 403 && badRefund.json?.code === 'forbidden', `status ${badRefund.status}`);

    // Promoter cannot read another promoter's settlement: 403 + audit row.
    const badSettlement = await req('GET', `${EDGE}/payments/promoters/${P1}/settlements`, { headers: bearer(promoterBFresh.accessToken) });
    check('security_control4_promoter_cannot_read_another_promoters_settlement', badSettlement.status === 403,
      `status ${badSettlement.status}`);

    const ownSettlement = await req('GET', `${EDGE}/payments/promoters/${P2}/settlements`, { headers: bearer(promoterBFresh.accessToken) });
    check('security_control4_promoter_can_read_own_settlement', ownSettlement.status === 200 && typeof ownSettlement.json?.grossMinor === 'number',
      `status ${ownSettlement.status}, grossMinor ${ownSettlement.json?.grossMinor}`);

    // Admin reads the promoter audit trail and sees the forbidden attempt.
    const promoterAudit = await req('GET', `${EDGE}/payments/audit/${P1}`, { headers: bearer(adminTokens.accessToken) });
    const pRows = Array.isArray(promoterAudit.json) ? promoterAudit.json : [];
    check('security_control4_forbidden_settlement_read_is_audited',
      promoterAudit.status === 200
        && pRows.some((r) => r.actorId === acc.promoterB && r.action === 'settlement.read' && r.outcome === 'forbidden'),
      `status ${promoterAudit.status}, rows=${pRows.length}`);

    // Buyer audit trail now also shows the forbidden refund.
    const ownerAgain = await req('GET', `${EDGE}/payments/audit/${chargeId}`, { headers: bearer(buyerBTokens.accessToken) });
    const rows2 = Array.isArray(ownerAgain.json) ? ownerAgain.json : [];
    check('security_control4_forbidden_refund_is_audited',
      ownerAgain.status === 200 && rows2.some((r) => r.actorId === acc.buyerA && r.action === 'refund' && r.outcome === 'forbidden'),
      `rows=${rows2.length}`);

    // Unknown resources are 404, not 403, so audit cannot enumerate.
    const unknownAudit = await req('GET', `${EDGE}/payments/audit/${randomUUID()}`, { headers: bearer(buyerBTokens.accessToken) });
    check('security_control4_unknown_audit_resource_is_404', unknownAudit.status === 404, `status ${unknownAudit.status}`);

    // Payments refund/charge audit rows also carry trace ids (sanity on trace propagation).
    const traceRes = await req('POST', `${EDGE}/payments/charges`, {
      headers: { ...bearer(buyerBTokens.accessToken), 'Idempotency-Key': `sec-charge-trace-${TS}`, traceparent: `00-${'ab'.repeat(16)}-${'cd'.repeat(8)}-01` },
      body: { holdId: `hold-sec-trace-${TS}`, accountId: acc.buyerB, amountMinor: 50_000, currency: 'IDR' },
    });
    check('security_control4_audited_charge_echoes_trace_id_header',
      traceRes.status === 201 && traceRes.headers.get('x-trace-id') === 'ab'.repeat(16),
      `status ${traceRes.status}, x-trace-id ${traceRes.headers.get('x-trace-id')}`);
  }

  // Buyer charges use the verified JWT subject; accountId in JSON is ignored.
  const buyerCharge = (await createAccount({ role: 'buyer' })).accountId;
  const buyerToken = (await tokenFor(buyerCharge)).accessToken;
  const staffToken = (await tokenFor(acc.admin)).accessToken;
  const chargePath = `${EDGE}/payments/charges`;
  const chargeKey = `buyer-${Date.now()}`;
  const chargeBody = { holdId: crypto.randomUUID(), accountId: acc.admin, amountMinor: 250000, currency: 'IDR' };
  const unauthenticatedCharge = await req('POST', chargePath, { headers: { 'Idempotency-Key': chargeKey }, body: chargeBody });
  check('security_control4_charge_without_bearer_is_unauthorized', unauthenticatedCharge.status === 401);
  const staffCharge = await req('POST', chargePath, { headers: { ...bearer(staffToken), 'Idempotency-Key': `staff-${Date.now()}` }, body: chargeBody });
  check('security_control4_staff_token_cannot_be_buyer_charge_identity', staffCharge.status === 403);
  const buyerChargeResult = await req('POST', chargePath, { headers: { ...bearer(buyerToken), 'Idempotency-Key': chargeKey }, body: chargeBody });
  check('security_control4_charge_subject_not_json_account_id', buyerChargeResult.status === 201 && buyerChargeResult.json?.accountId === buyerCharge, `status ${buyerChargeResult.status}, account ${buyerChargeResult.json?.accountId}`);
  const { accountId: _ignoredAccountId, ...replayBody } = chargeBody;
  const buyerReplay = await req('POST', chargePath, { headers: { ...bearer(buyerToken), 'Idempotency-Key': chargeKey }, body: replayBody });
  check('security_control4_charge_replay_ignores_account_id_field', buyerReplay.status === 201 && buyerReplay.json?.chargeId === buyerChargeResult.json?.chargeId, `status ${buyerReplay.status}`);

  // ---------------- control 5: enumeration + impossible-travel alerts
  {
    const noAdmin = await req('GET', `${EDGE}/payments/security/alerts`);
    check('security_control5_alerts_require_admin', noAdmin.status === 401, `status ${noAdmin.status}`);

    const direct = await req('POST', `${EDGE}/payments/internal/security/events`, {
      headers: { 'Content-Type': 'application/json' },
      body: { accountId: acc.burst, type: 'unpublished_read', resourceId: randomUUID() },
    });
    check('security_control5_internal_ingestion_requires_shared_key', direct.status === 401, `status ${direct.status}`);

    // Three misses are normal baseline activity and must not alert.
    let quiet404 = true;
    for (let i = 0; i < 3; i++) {
      const r = await req('GET', `${EDGE}/catalog/events/${randomUUID()}`, { headers: { 'X-Account-Id': acc.quiet } });
      if (r.status !== 404) quiet404 = false;
    }
    check('security_control5_normal_reads_keep_uniform_404', quiet404);

    const configuredMinimum = Number.parseInt(process.env.SECURITY_BURST_MIN_RESOURCES ?? '10', 10);
    const burstCount = Number.isInteger(configuredMinimum) && configuredMinimum >= 2 ? configuredMinimum : 10;
    const burstStarted = Date.now();
    let burst404 = true;
    for (let i = 0; i < burstCount; i++) {
      const r = await req('GET', `${EDGE}/catalog/events/${randomUUID()}`, { headers: { 'X-Account-Id': acc.burst } });
      if (r.status !== 404) burst404 = false;
    }
    const burst = await waitForAlert(acc.burst, 'unpublished_resource_burst');
    const totalBurstMs = Date.now() - burstStarted;
    check('security_control5_enumeration_burst_alerts_within_60s',
      Boolean(burst.alert) && burst404 && totalBurstMs <= 60_000
        && burst.alert?.details?.resourceCount >= burstCount,
      burst.alert ? `count ${burst.alert.details?.resourceCount}, wait ${burst.elapsedMs} ms` : `no alert after ${burst.elapsedMs} ms`);

    // Queue order means the earlier quiet events have also been processed now.
    const quietAlerts = await alertsFor(acc.quiet);
    check('security_control5_below_threshold_does_not_alert',
      !quietAlerts.some((row) => row.rule === 'unpublished_resource_burst'), `alerts ${quietAlerts.length}`);

    const firstLogin = await req('POST', `${EDGE}/payments/auth/token`, {
      body: { accountId: acc.staff, countryCode: 'US' },
    });
    track(firstLogin.json ?? {});
    const secondLogin = await req('POST', `${EDGE}/payments/auth/token`, {
      body: { accountId: acc.staff, countryCode: 'JP' },
    });
    track(secondLogin.json ?? {});
    check('security_control5_staff_location_logins_succeed', firstLogin.status === 200 && secondLogin.status === 200,
      `statuses ${firstLogin.status}/${secondLogin.status}`);
    const travel = await waitForAlert(acc.staff, 'impossible_travel');
    check('security_control5_impossible_travel_alerts_within_60s',
      Boolean(travel.alert) && travel.alert?.details?.previousCountry === 'US' && travel.alert?.details?.currentCountry === 'JP',
      travel.alert ? `${travel.alert.details.previousCountry} -> ${travel.alert.details.currentCountry}, wait ${travel.elapsedMs} ms` : 'no alert');
  }

  // --------------------------- control 6: sampled logs contain no secrets
  {
    const containers = ['ticketing-engine-edge-1', 'ticketing-engine-payments-1', 'ticketing-engine-catalog-1', 'ticketing-engine-inventory-1'];
    let sampled = '';
    let ok = true;
    for (const c of containers) {
      const res = spawnSync('docker', ['logs', '--tail', '250', c], { encoding: 'utf8' });
      if (res.error || res.status !== 0) { ok = false; break; }
      sampled += (res.stdout ?? '') + (res.stderr ?? '');
    }
    if (!ok) {
      skip('security_control6_logs_contain_no_tokens_or_secrets', 'docker logs unavailable');
    } else {
      const leaked = issuedSecrets.filter((s) => s && sampled.includes(s));
      const jwtPattern = /eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\./;
      const hasJwt = jwtPattern.test(sampled);
      const hasRefresh = /refreshToken["':\s]+[A-Za-z0-9_-]{30,}/.test(sampled);
      const linesSampled = sampled.split(/\r?\n/).filter(Boolean).length;
      check('security_control6_logs_contain_no_tokens_or_secrets',
        leaked.length === 0 && !hasJwt && !hasRefresh,
        `scanned ${linesSampled} lines from 4 services; leakedTokens=${leaked.length}, jwt=${hasJwt}, refresh=${hasRefresh}`);
    }
  }

  console.log(lines.join('\n'));
  console.log(`\nsecurity suite: ${passed}/${passed + failures} checks passed${skipped ? `, ${skipped} skipped` : ''}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
