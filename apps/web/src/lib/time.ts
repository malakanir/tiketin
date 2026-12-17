import { useEffect, useState } from 'react'

/**
 * Remaining milliseconds until a server-issued deadline.
 *
 * The buyer's clock is untrusted. We capture the offset between the server clock
 * and the local clock once, at hold creation, and compute everything from that
 * (ADR-0011). A laptop five minutes fast still sees the true countdown.
 */
export function useCountdown(
  expiresAt: string | null,
  serverTime: string | null,
): number | null {
  const [remaining, setRemaining] = useState<number | null>(null)

  useEffect(() => {
    if (!expiresAt || !serverTime) {
      setRemaining(null)
      return
    }

    const offset = new Date(serverTime).getTime() - Date.now()
    const target = new Date(expiresAt).getTime()

    const tick = () => setRemaining(Math.max(0, target - (Date.now() + offset)))
    tick()

    const id = window.setInterval(tick, 250)
    return () => window.clearInterval(id)
  }, [expiresAt, serverTime])

  return remaining
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return '--:--'
  const total = Math.ceil(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${s.toString().padStart(2, '0')}`
}

export function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(iso))
}
