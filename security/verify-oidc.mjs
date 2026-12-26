// Isolated OIDC/MFA fixture (ADR-0012). Fresh RSA keys; never log tokens.
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const edge = process.env.EDGE_URL ?? 'http://localhost:8000';
const inventory = process.env.INVENTORY_DIRECT_URL ?? 'http://localhost:8002';
const adminKey = process.env.PAYMENTS_ADMIN_KEY ?? 'dev-admin-key';
const run = Date.now().toString(36);
const admin = `oidc-admin-${run}`;
const buyer = `oidc-buyer-${run}`;
const otherBuyer = `oidc-other-buyer-${run}`;
const promoter = `oidc-promoter-${run}`;
const promoterId = `promoter-${run}`;
const event = `evt-oidc-${run}`;
const results = [];
const presentedTokens = [];
let failures = 0;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function check(name, ok, detail = '') {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

async function request(method, route, { headers = {}, body } = {}) {
  try {
    const res = await fetch(route.startsWith('http://') || route.startsWith('https://') ? route : edge + route, {
      method,
      headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  } catch (error) { return { status: 0, json: null, text: error.message }; }
}

function compose(args, extraEnv = {}) {
  const result = spawnSync('docker', ['compose', ...args], {
    env: { ...process.env, ...extraEnv }, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0)
    throw new Error(`docker compose failed (${result.status}): ${(result.stderr || result.stdout || '').slice(-4000)}`);
}
async function ready(mode = 'development') {
  const configured = spawnSync('docker', ['inspect', 'ticketing-engine-payments-1', '--format', '{{range .Config.Env}}{{println .}}{{end}}'], { encoding: 'utf8' });
  if (configured.status !== 0 || !configured.stdout.includes(`PAYMENTS_IDENTITY_MODE=${mode}\n`)) return false;
  for (let i = 0; i < 90; i++) {
    const responses = await Promise.all([
      request('GET', '/payments/health/ready'),
      request('GET', '/catalog/health/ready'),
      request('GET', `${inventory}/health/ready`),
    ]);
    if (responses.every(r => r.status === 200)) { await pause(500); return true; }
    await pause(500);
  }
  return false;
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyId = `fixture-${run}`;
const publicJwk = publicKey.export({ format: 'jwk' });
publicJwk.kid = keyId;
const jwks = { keys: [{ ...publicJwk, alg: 'RS256', use: 'sig' }] };
const privateJwk = privateKey.export({ format: 'jwk' });
delete privateJwk.kid;
const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
function token({ sub = admin, role = 'admin', issuer = 'https://identity.invalid.example/',
  audience = 'ticketing-payments', amr = ['pwd', 'otp'], promoterId: scope, ttl = 900,
  signer = privateJwk, alg = 'RS256', ...extra } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const encoded = `${b64({ typ: 'JWT', alg, kid: keyId })}.${b64({
    iss: issuer, aud: audience, sub, role, iat: now, exp: now + ttl,
    jti: crypto.randomUUID(), amr, ...(scope !== undefined ? { promoter_id: scope } : {}), ...extra,
  })}`;
  const signature = signer ? sign('RSA-SHA256', Buffer.from(encoded), { key: signer, format: 'jwk' }).toString('base64url') : '';
  const jwt = `${encoded}.${signature}`;
  presentedTokens.push(jwt);
  return jwt;
}

async function main() {
  const temp = await mkdtemp(path.join(tmpdir(), 'ticketing-oidc-'));
  await writeFile(path.join(temp, 'jwks.json'), JSON.stringify(jwks), { mode: 0o0600 });
  let activated = false;
  try {
    // This script is also a standalone check, not only a step after other suites.
    compose(['--profile', 'apps', 'up', '-d', '--build']);
    if (!await ready()) throw new Error('development payments did not become ready');
    for (const [id, role, pid] of [[admin, 'admin'], [buyer, 'buyer'], [promoter, 'promoter', promoterId]]) {
      const r = await request('POST', '/payments/accounts', { headers: { 'X-Admin-Key': adminKey }, body: { accountId: id, role, promoterId: pid } });
      if (r.status !== 201) throw new Error(`fixture account setup (${role}): ${r.status} ${r.text}`);
    }
    const seed = await request('POST', `${inventory}/admin/seed`, {
      body: { eventId: event, sections: [{ sectionId: 'ga-main', capacity: 10, priceMinor: 350000 }] },
    });
    if (seed.status !== 200) throw new Error(`event fixture failed: ${seed.status}`);

    // Prepare a real gated inventory hold before isolating payments from the
    // development identity bootstrap. Only the payment under test uses OIDC.
    const admission = await request('POST', `/admission?eventId=${event}`, { headers: { 'X-Account-Id': buyer } });
    if (admission.status !== 200 || typeof admission.json?.token !== 'string')
      throw new Error(`hold admission fixture failed: ${admission.status} ${admission.text}`);
    const hold = await request('POST', `/inventory/events/${event}/holds`, {
      headers: { 'X-Admission-Token': admission.json.token, 'Idempotency-Key': `oidc-hold-${run}` },
      body: { accountId: buyer, sectionId: 'ga-main', quantity: 1 },
    });
    if (hold.status !== 201) throw new Error(`OIDC hold fixture failed: ${hold.status} ${hold.text}`);

    const missing = spawnSync('docker', ['compose', 'run', '--rm', '--no-deps', '-e', 'PAYMENTS_IDENTITY_MODE=oidc', 'payments'], { encoding: 'utf8', timeout: 60_000 });
    check('Invalid production OIDC configuration fails startup', missing.status !== 0 && missing.status !== null, `exit ${missing.status ?? 'timeout'}`);

    compose(['-f', 'docker-compose.yml', '-f', 'security/oidc.compose.yml', 'up', '-d', '--no-deps', '--force-recreate', 'payments', 'edge', 'inventory'], { OIDC_JWKS_JSON: JSON.stringify(jwks) });
    activated = true;
    if (!await ready('oidc')) throw new Error('OIDC payments did not become ready');

    const bearer = (jwt) => ({ Authorization: `Bearer ${jwt}` });
    const provision = (jwt) => request('POST', '/payments/accounts', { headers: bearer(jwt), body: { role: 'buyer' } });
    const ok = await provision(token());
    check('Signed OIDC admin with MFA can provision a buyer', ok.status === 201, `status ${ok.status}`);
    check('Provision a distinct OIDC buyer', (await request('POST', '/payments/accounts', { headers: bearer(token()), body: { role: 'buyer', accountId: otherBuyer } })).status === 201);
    const newHold = async (owner) => {
      const admission = await request('POST', `/admission?eventId=${event}`, {
        headers: { 'X-Account-Id': admin, Authorization: `Bearer ${token({ sub: owner, role: 'buyer' })}` },
      });
      if (admission.status !== 200) throw new Error(`fixture admission failed: ${admission.status} ${admission.text}`);
      const created = await request('POST', `/inventory/events/${event}/holds`, {
        headers: { 'Idempotency-Key': crypto.randomUUID ? crypto.randomUUID() : `hold-${crypto.randomBytes(8).toString('hex')}`, 'X-Admission-Token': admission.json.token },
        body: { accountId: owner, sectionId: 'ga-main', quantity: 1 },
      });
      if (!created.json.holdId) throw new Error(`fixture hold failed: ${created.text}`);
      return created.json.holdId;
    };

    const badTokens = [
      ['wrong RSA signature rejected', token({ signer: wrongKey })],
      ['alg none rejected', token({ alg: 'none', signer: null })],
      ['wrong issuer rejected', token({ issuer: 'https://untrusted.invalid.example/' })],
      ['wrong audience rejected', token({ audience: 'inventory' })],
      ['expired token rejected', token({ ttl: -120 })],
      ['over-15-minute token rejected', token({ ttl: 901 })],
      ['database role binding required', token({ role: 'buyer' })],
      ['promoter scope binding required', token({ sub: promoter, role: 'promoter', promoterId: 'different-promoter' })],
    ];
    for (const [name, jwt] of badTokens) {
      const r = await provision(jwt);
      check(name, r.status === 401, `status ${r.status}, code ${r.json?.code ?? 'none'}`);
    }
    for (const [name, jwt] of [
      ['admin without MFA denied', token({ amr: ['pwd'] })],
      ['promoter without MFA denied', token({ sub: promoter, role: 'promoter', promoterId, amr: ['pwd'] })],
    ]) {
      const r = await (name.startsWith('admin') ? provision(jwt) : request('GET', `/payments/promoters/${promoterId}/settlements`, { headers: bearer(jwt) }));
      check(name, r.status === 403 && r.json?.code === 'mfa_required', `status ${r.status}, code ${r.json?.code ?? 'none'}`);
    }
    const readable = await request('GET', `/payments/promoters/${promoterId}/settlements`, { headers: bearer(token({ sub: promoter, role: 'promoter', promoterId })) });
    check('MFA promoter can reach their own API', readable.status !== 401 && readable.status !== 403, `status ${readable.status}`);

    const devRoutes = [
      await request('POST', '/payments/auth/token', { body: { accountId: admin } }),
      await request('POST', '/payments/auth/refresh', { body: { refreshToken: 'not-a-real-refresh-token' } }),
      await request('POST', '/payments/internal/buyer-token', { headers: { 'X-Account-Id': buyer, 'X-Admin-Key': adminKey } }),
      await request('POST', '/payments/accounts', { headers: { 'X-Admin-Key': adminKey }, body: { role: 'admin' } }),
    ];
    check('Legacy auth, buyer bootstrap and admin key are unavailable', devRoutes.slice(0, 3).every(r => r.status === 404) && devRoutes[3].status === 401, devRoutes.map(r => r.status).join(','));

    const unauthenticatedAdmission = await request('POST', `/admission?eventId=${event}`, { headers: { 'X-Account-Id': buyer } });
    check('OIDC admission requires a bearer and never falls back to development identity',
      unauthenticatedAdmission.status === 401 && unauthenticatedAdmission.json?.code === 'buyer_authentication_required',
      `status ${unauthenticatedAdmission.status}, body ${unauthenticatedAdmission.text}`);

    const otherHold = await newHold(otherBuyer);
    const crossBuyer = await request('POST', '/payments/charges', {
      headers: { ...bearer(token({ sub: otherBuyer, role: 'buyer' })), 'Idempotency-Key': `cross-buyer-${run}` },
      body: { holdId: hold.json.holdId, accountId: buyer, amountMinor: 350000, currency: 'IDR' },
    });
    check('OIDC charge rejects a hold owned by another buyer', crossBuyer.status === 403 && crossBuyer.json?.code === 'hold_owner_mismatch', `status ${crossBuyer.status}, body ${crossBuyer.text}`);
    const amountAttack = await request('POST', '/payments/charges', {
      headers: { ...bearer(token({ sub: buyer, role: 'buyer' })), 'Idempotency-Key': `amount-attack-${run}` },
      body: { holdId: hold.json.holdId, accountId: buyer, amountMinor: 1, currency: 'IDR' },
    });
    check('OIDC charge rejects a manipulated amount', amountAttack.status === 400 && amountAttack.json?.code === 'amount_mismatch', `status ${amountAttack.status}, body ${amountAttack.text}`);
    const internalUnauthorized = await request('GET', `/inventory/internal/holds/${hold.json.holdId}/payment-context`);
    check('Public edge does not expose inventory payment context', internalUnauthorized.status === 404, `status ${internalUnauthorized.status}`);

    const charge = await request('POST', '/payments/charges', {
      headers: { ...bearer(token({ sub: buyer, role: 'buyer', amr: ['pwd'] })), 'Idempotency-Key': `oidc-charge-${run}` },
      body: { holdId: hold.json.holdId, accountId: admin, amountMinor: 350000, currency: 'IDR' },
    });
    check('Real checkout charges the OIDC buyer, not the spoofed account', charge.status === 201 && charge.json?.accountId === buyer, `status ${charge.status}, body ${charge.text.slice(0, 160)}`);

    const replay = await request('POST', '/payments/charges', {
      headers: { ...bearer(token({ sub: buyer, role: 'buyer' })), 'Idempotency-Key': `oidc-charge-${run}` },
      body: { holdId: hold.json.holdId, accountId: admin, amountMinor: 350000, currency: 'IDR' },
    });
    check('Sold hold accepts an exact idempotent replay with its original charge', charge.status === 201 && replay.status === 201 && replay.json?.chargeId === charge.json?.chargeId,
      `charge ${charge.status}, replay ${replay.status}`);
    const second = await request('POST', '/payments/charges', {
      headers: { ...bearer(token({ sub: buyer, role: 'buyer' })), 'Idempotency-Key': `second-charge-${run}` },
      body: { holdId: hold.json.holdId, accountId: buyer, amountMinor: 350000, currency: 'IDR' },
    });
    check('Sold hold cannot be charged again with a different idempotency key', second.status === 409 && second.json?.code === 'hold_already_charged', `status ${second.status}, body ${second.text}`);

    const concurrentHold = await newHold(buyer);
    const canonicalVariants = [concurrentHold, concurrentHold.toUpperCase(), concurrentHold];
    const responses = await Promise.all(canonicalVariants.map(async (holdId, i) => request('POST', '/payments/charges', {
      headers: { ...bearer(token({ sub: buyer, role: 'buyer' })), 'Idempotency-Key': `concurrent-${run}-${i}` },
      body: { holdId, accountId: buyer, amountMinor: 350000, currency: 'IDR' },
    })));
    const count = spawnSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'sro', '-d', 'payments', '-Atc', `SELECT count(*) FROM charges WHERE hold_id = '${concurrentHold}'`], { encoding: 'utf8' });
    const losers = responses.filter(r => r.status === 409);
    check('Concurrent UUID case variants and new keys produce exactly one charge',
      count.status === 0 && count.stdout.trim() === '1' && responses.filter(r => r.status === 201).length === 1
      && losers.length === 2 && losers.every(r => r.json?.code === 'hold_already_charged'),
      `statuses ${responses.map(r => r.status).join(',')}, count ${count.stdout.trim()}, ${count.stderr.trim()}`);

    const logs = spawnSync('docker', ['compose', 'logs', '--tail', '1000', 'payments', 'edge'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    check('OIDC tokens and RSA private key absent from service logs', logs.status === 0
      && presentedTokens.every(jwt => !logs.stdout.includes(jwt) && !logs.stderr.includes(jwt))
      && !logs.stdout.includes(privateJwk.d) && !logs.stderr.includes(privateJwk.d));

    const disabled = await request('POST', `/payments/accounts/${buyer}/disable`, { headers: bearer(token()), body: {} });
    const afterDisable = await request('GET', `/payments/audit/${buyer}`, { headers: bearer(token({ sub: buyer, role: 'buyer', amr: ['pwd'] })) });
    check('Disabled external identity is rejected immediately', disabled.status === 200 && afterDisable.status === 401,
      `disable ${disabled.status}, subsequent access ${afterDisable.status}`);
  } catch (error) {
    check('OIDC fixture execution', false, error.message);
  } finally {
    if (activated) {
      try {
        compose(['up', '-d', '--no-deps', '--force-recreate', 'payments', 'edge', 'inventory']);
        if (!await ready()) throw new Error('development payments did not recover readiness');
        check('Development identity mode is restored after the fixture', true);
      } catch (error) {
        check('Development identity mode is restored after the fixture', false, error.message);
      }
    }
    await rm(temp, { recursive: true, force: true });
    console.log(results.join('\n'));
    console.log(`\nSUMMARY: ${results.length - failures}/${results.length} OIDC checks passed`);
    process.exitCode = failures ? 1 : 0;
  }
}
await main();
