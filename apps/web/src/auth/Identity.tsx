import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  newBrowserOidcClient,
  newOidcNonce,
  sessionFor,
  type IdentitySession,
} from './OidcConfig'
import { browserEnv } from './Runtime'

export type IdentityMode = 'development' | 'oidc'
type AuthStatus = 'loading' | 'ready' | 'redirecting' | 'error'

interface IdentityContextValue {
  mode: IdentityMode
  session: IdentitySession | null
  status: AuthStatus
  error: string | null
  signIn: () => Promise<void>
  clearSession: () => Promise<void>
}

const IdentityContext = createContext<IdentityContextValue>({
  mode: 'development',
  session: null,
  status: 'ready',
  error: null,
  signIn: async () => {},
  clearSession: async () => {},
})

export function readIdentityMode(env: Partial<ImportMetaEnv>): IdentityMode {
  const raw = env.VITE_IDENTITY_MODE || 'development'
  if (raw !== 'development' && raw !== 'oidc')
    throw new Error(`Unsupported frontend identity mode: ${raw}`)
  return raw
}

function localReturnTo(value: unknown): string {
  if (!value || typeof value !== 'object') return '/'
  const state = value as { returnTo?: unknown }
  if (typeof state.returnTo !== 'string') return '/'
  try {
    const url = new URL(state.returnTo, window.location.origin)
    return url.origin === window.location.origin
      ? `${url.pathname}${url.search}${url.hash}`
      : '/'
  } catch {
    return '/'
  }
}

export function IdentityProvider({ children }: { children: ReactNode }) {
  const [mode] = useState(() => readIdentityMode(browserEnv()))
  // A malformed OIDC build has no usable manager. That fails closed; it does
  // not silently fall back to self-selected development identities.
  const manager = useMemo(() => {
    try {
      return mode === 'oidc' ? newBrowserOidcClient() : null
    } catch {
      return null
    }
  }, [mode])
  const [session, setSession] = useState<IdentitySession | null>(null)
  const [status, setStatus] = useState<AuthStatus>(
    mode === 'oidc' ? 'loading' : 'ready',
  )
  const [error, setError] = useState<string | null>(null)
  const callbackInProgress = useRef<Promise<
    import('oidc-client-ts').User
  > | null>(null)

  useEffect(() => {
    if (mode !== 'oidc') return
    if (!manager) {
      setStatus('error')
      setError(
        'External sign-in is not configured correctly. Purchasing is unavailable.',
      )
      return
    }
    let active = true
    const loaded = (user: Parameters<typeof sessionFor>[0]) => {
      if (active) setSession(sessionFor(user))
    }
    const expired = () => {
      if (!active) return
      setSession(null)
      setError(
        'Your sign-in expired. Sign in again to pay or request admission.',
      )
    }
    const unloaded = () => {
      if (active) setSession(null)
    }
    manager.events.addUserLoaded(loaded)
    manager.events.addUserUnloaded(unloaded)
    manager.events.addAccessTokenExpired(expired)

    const initialize = async () => {
      try {
        let user
        if (window.location.pathname === '/auth/callback') {
          const callback =
            callbackInProgress.current ?? manager.signinRedirectCallback()
          callbackInProgress.current = callback
          user = await callback
          if (active)
            window.history.replaceState(null, '', localReturnTo(user.state))
        } else {
          user = await manager.getUser()
        }
        if (!active) return
        setSession(sessionFor(user))
        setStatus('ready')
        if (!sessionFor(user))
          setError('Sign in with your organization to purchase tickets.')
      } catch {
        if (!active) return
        setSession(null)
        setStatus('ready')
        setError(
          'External sign-in failed. No development identity was used; try signing in again.',
        )
      }
    }
    void initialize()
    return () => {
      active = false
      manager.events.removeUserLoaded(loaded)
      manager.events.removeUserUnloaded(unloaded)
      manager.events.removeAccessTokenExpired(expired)
    }
  }, [manager, mode])

  async function signIn(): Promise<void> {
    if (mode !== 'oidc' || !manager || status === 'redirecting') return
    setError(null)
    setStatus('redirecting')
    try {
      // No account ID or PII in OIDC state; the provider/account database
      // binding, not this navigation hint, determines the authorized buyer.
      await manager.signinRedirect({
        nonce: newOidcNonce(),
        state: {
          returnTo: `${window.location.pathname}${window.location.search}`,
        },
      } as Parameters<typeof manager.signinRedirect>[0] & { nonce: string })
    } catch {
      setStatus('ready')
      setError(
        'Could not open external sign-in. Purchasing is still signed out.',
      )
    }
  }

  async function clearSession(): Promise<void> {
    setSession(null)
    setStatus('ready')
    setError(
      'The local browser session was cleared. Provider logout is not implied.',
    )
    if (manager) await manager.removeUser()
  }

  return (
    <IdentityContext.Provider
      value={{ mode, session, status, error, signIn, clearSession }}
    >
      {children}
    </IdentityContext.Provider>
  )
}

export function useIdentity(): IdentityContextValue {
  return useContext(IdentityContext)
}
