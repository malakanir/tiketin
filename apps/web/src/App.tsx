import { useEffect, useState } from 'react'
import {
  useAcquireHold,
  useAdmission,
  useEvent,
  useEvents,
  useReleaseHold,
} from './api/hooks'
import { ApiError, accountId } from './api/client'
import { useIdentity } from './auth/Identity'
import { formatDateTime, useCountdown } from './lib/time'
import { WaitingRoom } from './components/WaitingRoom'
import { SectionPicker } from './components/SectionPicker'
import { HoldTimer } from './components/HoldTimer'
import { Checkout } from './components/Checkout'
import type { Hold } from './types/api'

const MAX_PER_ACCOUNT = 4

type Phase =
  | { kind: 'browse' }
  | { kind: 'waiting'; retryAfter: number }
  | { kind: 'holding'; hold: Hold }
  | { kind: 'paid'; hold: Hold }

export function App() {
  const identity = useIdentity()
  const [eventId, setEventId] = useState<string | null>(null)
  const [sectionId, setSectionId] = useState('')
  const [quantity, setQuantity] = useState(1)
  const [phase, setPhase] = useState<Phase>({ kind: 'browse' })
  const [notice, setNotice] = useState<string | null>(null)
  const events = useEvents()
  const event = useEvent(eventId)
  const admission = useAdmission(eventId ?? '')
  const acquire = useAcquireHold()
  const release = useReleaseHold()
  const activeHold =
    phase.kind === 'holding' || phase.kind === 'paid' ? phase.hold : null
  const remaining = useCountdown(
    activeHold?.expiresAt ?? null,
    activeHold?.serverTime ?? null,
  )

  useEffect(() => {
    setSectionId('')
    setQuantity(1)
    setPhase({ kind: 'browse' })
    setNotice(null)
  }, [eventId])

  useEffect(() => {
    if (identity.mode !== 'oidc' || !activeHold?.accountId) return
    if (activeHold.accountId !== identity.session?.subject) {
      setPhase({ kind: 'browse' })
      setNotice(
        'Sign-in changed or cleared. Select the event to start a new purchase.',
      )
    }
  }, [identity.mode, identity.session, activeHold?.accountId])

  useEffect(() => {
    if (phase.kind === 'holding' && remaining === 0) {
      setPhase({ kind: 'browse' })
      setNotice(
        'HOLD_EXPIRED: Your hold expired. The seats went back to the pool.',
      )
    }
  }, [remaining, phase.kind])

  const sections = event.data?.sections ?? []
  const selectedSection = sections.find((s) => s.id === sectionId)
  const needsSignIn =
    identity.mode === 'oidc' &&
    (!identity.session || identity.session.expiresAt <= Date.now() / 1000 + 5)

  async function startPurchase() {
    if (!eventId || !sectionId) return
    if (needsSignIn) {
      await identity.signIn()
      return
    }
    setNotice(null)
    try {
      const authorization =
        identity.mode === 'oidc' ? identity.session?.accessToken : undefined
      const account =
        identity.mode === 'oidc' ? identity.session!.subject : accountId()
      const admitted = await admission.mutateAsync({
        accountId: account,
        ...(authorization ? { authorization: `Bearer ${authorization}` } : {}),
      })
      const hold = await acquire.mutateAsync({
        eventId,
        accountId: account,
        sectionId,
        quantity,
        admissionToken: admitted.token,
        idempotencyKey: crypto.randomUUID(),
      })
      setPhase({
        kind: 'holding',
        hold: {
          ...hold,
          accountId: account,
          paymentToken:
            identity.mode === 'oidc' ? undefined : admitted.paymentToken,
        },
      })
    } catch (err) {
      if (!(err instanceof ApiError)) {
        setNotice('Something went wrong. Try again.')
        return
      }
      switch (err.status) {
        case 401:
          setNotice(
            'The identity service rejected this session. Sign in again to purchase.',
          )
          void identity.clearSession()
          break
        case 429:
          setPhase({ kind: 'waiting', retryAfter: err.retryAfter ?? 15 })
          break
        case 409:
          setNotice('Those seats just went. Pick another section or quantity.')
          break
        case 422:
          setNotice(
            `Limit is ${MAX_PER_ACCOUNT} tickets per account for this event.`,
          )
          break
        case 503:
          setNotice(
            'Ticketing is temporarily unavailable. We did not sell your seat twice.',
          )
          break
        default:
          setNotice(err.message)
      }
    }
  }

  async function cancelHold() {
    if (!activeHold) return
    await release.mutateAsync({
      holdId: activeHold.holdId,
      eventId: activeHold.eventId,
      idempotencyKey: crypto.randomUUID(),
    })
    setPhase({ kind: 'browse' })
    setNotice('Seats released.')
  }

  return (
    <div className="shell">
      <header>
        <h1>ticketing-engine</h1>
        <p className="tagline">
          A seat allocation exercise. Not a ticket seller. See{' '}
          <code>docs/adr</code>.
        </p>
      </header>
      <main>
        <aside className="panel">
          <h2>Events</h2>
          {events.isLoading && <p className="muted">Loading…</p>}
          {events.isError && <p className="error">Could not load events.</p>}
          <ul className="events">
            {(events.data ?? []).map((e) => (
              <li key={e.id}>
                <button
                  className={e.id === eventId ? 'link is-active' : 'link'}
                  onClick={() => setEventId(e.id)}
                >
                  <span className="event-title">{e.title}</span>
                  <span className="muted">{formatDateTime(e.startsAt)}</span>
                </button>
              </li>
            ))}
          </ul>
          {identity.mode === 'oidc' && (
            <section className="identity" aria-label="External sign-in">
              <h2>External sign-in</h2>
              {identity.session ? (
                <p>
                  Signed in. Sign-in expires at{' '}
                  {new Date(
                    identity.session.expiresAt * 1000,
                  ).toLocaleTimeString()}
                  .
                </p>
              ) : (
                <p className="muted">
                  Sign in with your organization before purchasing.
                </p>
              )}
              {identity.error && (
                <p className="error" role="alert">
                  {identity.error}
                </p>
              )}
              <button
                onClick={() => {
                  void identity.signIn()
                }}
                disabled={
                  identity.status === 'loading' ||
                  identity.status === 'redirecting'
                }
              >
                {identity.status === 'redirecting'
                  ? 'Opening sign-in…'
                  : identity.session
                    ? 'Sign in again'
                    : 'Sign in'}
              </button>
              {identity.session && (
                <button
                  className="secondary"
                  onClick={() => {
                    void identity.clearSession()
                  }}
                >
                  Clear local session
                </button>
              )}
            </section>
          )}
        </aside>
        <section className="content">
          {!eventId && <p className="muted">Pick an event to begin.</p>}
          {eventId && event.isLoading && (
            <p className="muted">Loading event…</p>
          )}
          {eventId && event.isError && (
            <p className="error">Could not load that event.</p>
          )}
          {event.data && phase.kind === 'browse' && (
            <SectionPicker
              event={event.data}
              sectionId={sectionId}
              quantity={quantity}
              maxPerAccount={MAX_PER_ACCOUNT}
              busy={
                acquire.isPending ||
                admission.isPending ||
                identity.status === 'loading' ||
                identity.status === 'redirecting'
              }
              onSectionChange={setSectionId}
              onQuantityChange={setQuantity}
              onSubmit={
                needsSignIn
                  ? () => {
                      void identity.signIn()
                    }
                  : startPurchase
              }
            />
          )}
          {phase.kind === 'waiting' && (
            <WaitingRoom
              retryAfter={phase.retryAfter}
              message="We are letting people in gradually so the sale stays fair."
              onRetry={startPurchase}
            />
          )}
          {(phase.kind === 'holding' || phase.kind === 'paid') && (
            <div className="stack">
              <HoldTimer remainingMs={remaining} />
              {phase.kind === 'holding' ? (
                <Checkout
                  hold={phase.hold}
                  paymentToken={
                    identity.mode === 'oidc'
                      ? (identity.session?.accessToken ?? '')
                      : (phase.hold.paymentToken ?? '')
                  }
                  requiresAuthentication={needsSignIn}
                  onAuthenticate={identity.signIn}
                  onAuthenticationRejected={
                    identity.mode === 'oidc'
                      ? () => {
                          void identity.clearSession()
                        }
                      : undefined
                  }
                  sectionName={selectedSection?.name ?? 'Section'}
                  priceMinor={selectedSection!.priceMinor}
                  onPaid={() => setPhase({ kind: 'paid', hold: phase.hold })}
                  onRelease={cancelHold}
                />
              ) : (
                <section className="panel" aria-live="polite">
                  <h2>You are in</h2>
                  <p>
                    {phase.hold.quantity} ticket(s) confirmed. Hold{' '}
                    <span className="mono">
                      {phase.hold.holdId.slice(0, 8)}
                    </span>{' '}
                    is now sold.
                  </p>
                </section>
              )}
            </div>
          )}
          {notice && (
            <p className="notice" role="status">
              {notice}
            </p>
          )}
        </section>
      </main>
    </div>
  )
}
