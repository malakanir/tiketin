import { useState } from 'react'
import type { Hold } from '../types/api'
import { accountId, ApiError } from '../api/client'

interface Props {
  hold: Hold
  sectionName: string
  onPaid: () => void
  onRelease: () => void
}

const PRICE_PER_TICKET_MINOR = 250_000

export function Checkout({ hold, sectionName, onPaid, onRelease }: Props) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const total = PRICE_PER_TICKET_MINOR * hold.quantity

  async function pay() {
    setBusy(true)
    setError(null)
    try {
      // Same idempotency key on every retry of this exact purchase (ADR-0011).
      const key = `pay-${hold.holdId}`
      const res = await fetch(`/api/payments/charges`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          holdId: hold.holdId,
          accountId: accountId(),
          amountMinor: total,
          currency: 'IDR',
        }),
      })

      if (!res.ok) {
        if (res.status === 402) throw new ApiError(402, 'declined', 'Card declined. Try another card.')
        throw new ApiError(res.status, 'charge_failed', `Charge failed (${res.status}).`)
      }

      onPaid()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Charge failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel">
      <h2>Checkout</h2>
      <dl className="summary">
        <dt>Tickets</dt>
        <dd>{hold.quantity}</dd>
        <dt>Section</dt>
        <dd>{sectionName}</dd>
        <dt>Hold</dt>
        <dd className="mono">{hold.holdId.slice(0, 8)}</dd>
        <dt>Total</dt>
        <dd>{new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR' }).format(total)}</dd>
      </dl>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <div className="actions">
        <button onClick={pay} disabled={busy}>
          {busy ? 'Charging…' : 'Pay'}
        </button>
        <button className="secondary" onClick={onRelease} disabled={busy}>
          Release seats
        </button>
      </div>
      <p className="hint">
        Unverified in this build: the payment provider is a stub. The idempotency key and the
        ledger are real.
      </p>
    </section>
  )
}
