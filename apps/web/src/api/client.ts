import { traceparent } from '../lib/trace'

const BASE = import.meta.env.VITE_EDGE_URL ?? '/api'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      traceparent: traceparent(),
      ...(init.headers ?? {}),
    },
  })

  if (!res.ok) {
    let code = 'unknown'
    let message = res.statusText || `HTTP ${res.status}`
    try {
      const body = (await res.json()) as { code?: string; message?: string }
      code = body.code ?? code
      message = body.message ?? message
    } catch {
      // empty or non-JSON body — keep the status text
    }
    const retryAfter = Number(res.headers.get('Retry-After') ?? '') || undefined
    throw new ApiError(res.status, code, message, retryAfter)
  }

  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

/** Development identity only; OIDC authority comes from the verified subject. */
export function accountId(): string {
  const key = 'te.accountId'
  let id = localStorage.getItem(key)
  if (!id) {
    id = crypto.randomUUID()
    localStorage.setItem(key, id)
  }
  return id
}
