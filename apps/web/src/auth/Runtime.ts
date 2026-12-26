interface PublicRuntimeConfig {
  VITE_IDENTITY_MODE?: string
  VITE_OIDC_AUTHORITY?: string
  VITE_OIDC_CLIENT_ID?: string
  VITE_OIDC_SCOPES?: string
  OIDC_TEST_FIXTURE?: string
}

declare global {
  interface Window {
    __TICKETING_CONFIG__?: PublicRuntimeConfig
  }
}

/** Only public client settings. Never supply a client secret here. */
export function browserEnv(): ImportMetaEnv {
  const runtime =
    typeof window === 'undefined' ? {} : (window.__TICKETING_CONFIG__ ?? {})
  return { ...import.meta.env, ...runtime }
}
