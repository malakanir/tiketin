import {
  InMemoryWebStorage,
  Log,
  UserManager,
  WebStorageStateStore,
  type UserManagerSettings,
} from 'oidc-client-ts'
import { browserEnv } from './Runtime'

export interface IdentitySession {
  subject: string
  accessToken: string
  expiresAt: number
}

type PublicEnv = Partial<ImportMetaEnv>

function isLoopback(url: URL): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

/** Public client: no secret, refresh token, or self-selected account ID. */
export function oidcSettings(
  env: PublicEnv,
  origin: string,
  transientStore?: Storage,
): UserManagerSettings {
  const authority = (env.VITE_OIDC_AUTHORITY ?? '').trim()
  const clientId = (env.VITE_OIDC_CLIENT_ID ?? '').trim()
  if (!authority || !clientId)
    throw new Error('OIDC authority and public client ID are required.')
  const issuer = new URL(authority)
  const localFixture = isLoopback(issuer) && env.OIDC_TEST_FIXTURE === '1'
  if (issuer.protocol !== 'https:' && !localFixture) {
    throw new Error(
      'The identity provider must use HTTPS outside the local fixture.',
    )
  }
  if (issuer.username || issuer.password || issuer.search || issuer.hash) {
    throw new Error('The identity provider URL is not a valid issuer URI.')
  }
  const callback = new URL('/auth/callback', origin)
  const localLoopback = isLoopback(callback) && env.OIDC_TEST_FIXTURE === '1'
  if (
    callback.protocol !== 'https:' &&
    !(callback.protocol === 'http:' && localLoopback)
  ) {
    throw new Error('The production application callback must use HTTPS.')
  }
  const scope = (env.VITE_OIDC_SCOPES ?? 'openid').trim()
  if (!scope.split(/\s+/).includes('openid'))
    throw new Error('OIDC scope must include openid.')
  return {
    authority,
    client_id: clientId,
    redirect_uri: callback.toString(),
    response_type: 'code',
    scope,
    // Library default is PKCE S256. State and nonce are generated per attempt.
    disablePKCE: false,
    loadUserInfo: false,
    automaticSilentRenew: false,
    monitorSession: false,
    stateStore: new WebStorageStateStore({
      store:
        transientStore ??
        (typeof window === 'undefined'
          ? new InMemoryWebStorage()
          : window.sessionStorage),
    }),
    // Access and ID tokens are not persisted in session or local storage.
    userStore: new WebStorageStateStore({ store: new InMemoryWebStorage() }),
  }
}

export function newBrowserOidcClient(): UserManager {
  // Do not put codes, state, tokens, or PKCE material into console logs.
  Log.setLevel(Log.NONE)
  return new UserManager(oidcSettings(browserEnv(), window.location.origin))
}

export function newOidcNonce(): string {
  // oidc-client-ts persists this nonce with its one-time signin state.
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (value) =>
    value.toString(16).padStart(2, '0'),
  ).join('')
}

export function sessionFor(
  user: {
    access_token: string
    expires_at?: number
    profile: { sub?: string; exp?: number }
  } | null,
): IdentitySession | null {
  if (!user) return null
  const expiresAt = user.expires_at ?? 0
  if (
    !user.access_token ||
    !user.profile.sub ||
    !Number.isFinite(expiresAt) ||
    !Number.isFinite(user.profile.exp) ||
    user.profile.exp! <= Date.now() / 1000 + 5 ||
    expiresAt <= Date.now() / 1000 + 5
  )
    return null
  return {
    subject: user.profile.sub,
    accessToken: user.access_token,
    expiresAt,
  }
}
