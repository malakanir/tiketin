import { useState } from 'react'
import type { Hold } from '../types/api'
import { ApiError } from '../api/client'

interface Props {
  hold: Hold
  sectionName: string
  priceMinor: number
  paymentToken: string
  requiresAuthentication: boolean
  onAuthenticate: () => Promise<void>
  onAuthenticationRejected?: () => void
  onPaid: () => void
  onRelease: () => void
}

export function Checkout({
  hold,
  paymentToken,
  sectionName,
  priceMinor,
  requiresAuthentication,
  onAuthenticate,
  onAuthenticationRejected,
  onPaid,
  onRelease,
}: Props) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Catalog-derived presentation amount; payments validates the authoritative
  // inventory hold owner and price rather than trusting this browser value.
  const total = priceMinor * hold.quantity

  async function pay() {
    if (requiresAuthentication || !paymentToken) {
      await onAuthenticate()
      return
    }
    setBusy(true)
    setError(null)
    try {
      // Same idempotency key on every retry of this exact purchase (ADR-0011).
      const res = await fetch(`/api/payments/charges`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': `pay-${hold.holdId}`,
          Authorization: `Bearer ${paymentToken}`,
        },
        body: JSON.stringify({
          holdId: hold.holdId,
          amountMinor: total,
          currency: 'IDR',
        }),
      })
      if (!res.ok) {
        if (res.status === 401) {
          onAuthenticationRejected?.()
          setError('Your session was rejected. Sign in again to continue.')
          return
        }
        if (res.status === 402)
          throw new ApiError(
            402,
            'declined',
            'Card declined. Try another card.',
          )
        throw new ApiError(
          res.status,
          'charge_failed',
          `Charge failed (${res.status}).`,
        )
      }

      // Retrying keeps the same charge key; the payment-triggered saga has
      // already confirmed the hold, so this is a safe idempotent fallback.
      const confirmed = await fetch(
        `/api/inventory/holds/${hold.holdId}/confirm`,
        {
          method: 'POST',
          headers: {
            'Idempotency-Key': `confirm-${hold.holdId}`,
            Authorization: `Bearer ${paymentToken}`,
          },
        },
      )
      if (!confirmed.ok)
        throw new ApiError(
          confirmed.status,
          'settle_pending',
          'Payment recorded. Settlement has not completed; retry safely.',
        )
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
        <dd>
          {new Intl.NumberFormat('id-ID', {
            style: 'currency',
            currency: 'IDR',
          }).format(total)}
        </dd>
      </dl>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button onClick={pay} disabled={busy}>
          {busy
            ? 'Charging…'
            : requiresAuthentication || !paymentToken
              ? 'Sign in to pay'
              : 'Pay'}
        </button>
        <button className="secondary" onClick={onRelease} disabled={busy}>
          Release seats
        </button>
      </div>
      <p className="hint">
        {requiresAuthentication
          ? 'External sign-in uses Authorization Code + PKCE. Access tokens stay in memory and are not refreshed silently.'
          : 'Unverified in this build: the payment provider is a stub. The idempotency key and the ledger are real.'}
      </p>
    </section>
  )
}
