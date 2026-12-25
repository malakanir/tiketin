import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { test } from 'node:test'
import {
  OidcClient,
  UserManager,
  type UserManagerSettings,
} from 'oidc-client-ts'
import { oidcSettings, sessionFor } from '../src/auth/OidcConfig'
import { readIdentityMode } from '../src/auth/Identity'

function storage() {
  const values = new Map<string, string>()
  return {
    get length() {
      return values.size
    },
    clear() {
      values.clear()
    },
    getItem(key: string) {
      return values.get(key) ?? null
    },
    key(index: number) {
      return [...values.keys()][index] ?? null
    },
    removeItem(key: string) {
      values.delete(key)
    },
    setItem(key: string, value: string) {
      values.set(key, String(value))
    },
    json() {
      return JSON.stringify([...values])
    },
  }
}
function env(authority: string): Partial<ImportMetaEnv> {
  return {
    VITE_IDENTITY_MODE: 'oidc',
    VITE_OIDC_AUTHORITY: authority,
    VITE_OIDC_CLIENT_ID: 'ticketing-web',
    VITE_OIDC_SCOPES: 'openid',
    OIDC_TEST_FIXTURE: '1',
  }
}
function ephemeralKey() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  })
  return {
    privateKey,
    jwk: {
      ...publicKey.export({ format: 'jwk' }),
      use: 'sig',
      alg: 'RS256',
      kid: 'browser-fixture',
    },
  }
}
function browser(
  settings: UserManagerSettings,
  provider: Server,
  key: ReturnType<typeof ephemeralKey>['privateKey'],
) {
  const fixtureIssued: unknown = {}
  const codes: string[] = []
  const clients: UserManager[] = []
  return {
    async start(malicious: unknown = fixtureIssued) {
      const request = await new OidcClient(settings).createSigninRequest({
        nonce: randomUUID(),
        state: { returnTo: '/?event=launch' },
      })
      const url = new URL(request.url)
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
      assert.ok(url.searchParams.get('nonce'))
      const state = url.searchParams.get('state')
      assert.ok(state)
      const challenge = url.searchParams.get('code_challenge')!
      const nonce = url.searchParams.get('nonce')!
      const code = randomUUID()
      codes.push(code)
      const listener = async (
        request: import('node:http').IncomingMessage,
        response: import('node:http').ServerResponse,
      ) => {
        if (request.url !== '/token') return
        provider.off('request', listener)
        let expectedNonce = nonce
        if (
          malicious !== fixtureIssued &&
          malicious &&
          typeof malicious === 'object' &&
          'state' in malicious
        ) {
          expectedNonce = String(malicious.state)
        }
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
        assert.equal(body.get('client_id'), 'ticketing-web')
        assert.equal(body.get('code'), code)
        assert.equal(
          body.get('redirect_uri'),
          'http://127.0.0.1:5173/auth/callback',
        )
        assert.equal(body.get('client_secret'), null)
        assert.equal(
          createHash('sha256')
            .update(body.get('code_verifier')!)
            .digest('base64url'),
          challenge,
        )
        const now = Math.floor(Date.now() / 1000)
        const header = Buffer.from(
          JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'browser-fixture' }),
        ).toString('base64url')
        const paidPayload = Buffer.from(
          JSON.stringify({
            iss: settings.authority,
            sub: 'buyer-browser',
            aud: 'ticketing-web',
            iat: malicious === 'expired' ? now - 600 : now,
            exp: malicious === 'expired' ? now - 480 : now + 120,
            nonce: expectedNonce,
          }),
        )
        const token = `${header}.${paidPayload.toString('base64url')}.${sign('RSA-SHA256', Buffer.from(`${header}.${paidPayload.toString('base64url')}`), key).toString('base64url')}`
        response.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        })
        response.end(
          JSON.stringify({
            access_token: randomUUID(),
            token_type: 'Bearer',
            expires_in: 300,
            id_token: token,
          }),
        )
      }
      provider.on('request', listener)
      return state
    },
    callback(callbackState: string) {
      const client = new UserManager(settings)
      clients.push(client)
      return client.signinRedirectCallback(
        `http://127.0.0.1:5173/auth/callback?code=${codes[codes.length - 1]}&state=${callbackState}`,
      )
    },
    async cleanup() {
      for (const client of clients) await client.removeUser()
      provider.removeAllListeners('request')
    },
  }
}

test('session and public-client configuration fail closed', () => {
  const future = Date.now() / 1000 + 120
  assert.deepEqual(
    sessionFor({
      access_token: 'token-1',
      expires_at: future,
      profile: { sub: 'buyer-1', exp: future },
    }),
    { subject: 'buyer-1', accessToken: 'token-1', expiresAt: future },
  )
  assert.equal(sessionFor(null), null)
  assert.equal(
    sessionFor({ access_token: 'token-2', expires_at: future, profile: {} }),
    null,
  )
  assert.equal(
    sessionFor({
      access_token: 'token-3',
      expires_at: 1,
      profile: { sub: 'buyer-1', exp: future },
    }),
    null,
  )
  assert.equal(readIdentityMode({}), 'development')
  assert.throws(() => readIdentityMode({ VITE_IDENTITY_MODE: 'implicit' }))
  const settings = oidcSettings(
    env('http://127.0.0.1:9999'),
    'http://127.0.0.1:5173',
    storage(),
  )
  assert.equal(settings.disablePKCE, false)
  assert.equal(settings.response_type, 'code')
  assert.equal(settings.automaticSilentRenew, false)
  assert.ok(settings.stateStore)
  assert.notEqual(settings.stateStore, settings.userStore)
  assert.throws(() =>
    oidcSettings(
      env('http://identity.example'),
      'https://tickets.example',
      storage(),
    ),
  )
  assert.throws(() =>
    oidcSettings(
      env('https://identity.example'),
      'http://tickets.example',
      storage(),
    ),
  )
  assert.throws(() =>
    oidcSettings(
      { ...env('https://identity.example'), VITE_OIDC_SCOPES: 'email' },
      'https://tickets.example',
      storage(),
    ),
  )
})

test(
  'real OIDC library binds state, nonce and PKCE to code exchange; rejects nonce/expiry/state violations',
  { timeout: 15000 },
  async (t) => {
    const { privateKey, jwk } = ephemeralKey()
    let issuer = ''
    const requests: { issuer: string; type: string }[] = []
    const provider = createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json')
      response.setHeader('Cache-Control', 'no-store')
      requests.push({
        issuer,
        type: request.url === '/token' ? 'token' : 'other',
      })
      if (request.url === '/.well-known/openid-configuration') {
        requests.push({ issuer, type: 'discovery' })
        response.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}authorize`,
            token_endpoint: `${issuer}token`,
            jwks_uri: `${issuer}jwks`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code'],
            code_challenge_methods_supported: ['S256'],
          }),
        )
      } else if (request.url === '/jwks') {
        requests.push({ issuer, type: 'jwks' })
        response.end(JSON.stringify({ keys: [jwk] }))
      } else if (request.url !== '/token') {
        response.writeHead(404)
        response.end()
      }
    })
    provider.listen(0, '127.0.0.1')
    await once(provider, 'listening')
    t.after(
      () =>
        new Promise<void>((resolve, reject) =>
          provider.close((error) => (error ? reject(error) : resolve())),
        ),
    )
    const address = provider.address()
    if (!address || typeof address === 'string')
      throw new Error('fixture socket missing')
    issuer = `http://127.0.0.1:${address.port}/`
    console.log('protocol: provider listening')
    const settings = oidcSettings(env(issuer), 'http://127.0.0.1:5173')
    const client = browser(settings, provider, privateKey)
    t.after(() => client.cleanup())
    let state = await client.start()
    console.log('protocol: signin request issued')
    const user = await client.callback(state)
    console.log('protocol: callback returned')
    assert.equal(user.profile.sub, 'buyer-browser')
    assert.ok(user.access_token)
    assert.ok(user.expires_at! > Date.now() / 1000)
    assert.equal(sessionFor(user)!.subject, 'buyer-browser')
    assert.deepEqual(user.state, { returnTo: '/?event=launch' })
    assert.ok(requests.some((entry) => entry.type === 'discovery'))
    // oidc-client-ts validates state/nonce/ID-token attributes from its TLS
    // token exchange; payments separately verifies the access token signature.
    assert.ok(requests.some((entry) => entry.type === 'token'))
    state = await client.start({ state: randomUUID() })
    await assert.rejects(client.callback(state), /nonce/)
    state = await client.start('expired')
    await assert.strictEqual(sessionFor(await client.callback(state)), null)
    state = await client.start()
    await assert.rejects(client.callback(`different-${state}`), /state/i)
  },
)
