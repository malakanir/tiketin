import { useEffect, useState } from 'react'
import { useAcquireHold, useAdmission, useEvent, useEvents, useReleaseHold } from './api/hooks'
import { ApiError } from './api/client'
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
  const remaining = useCountdown(activeHold?.expiresAt ?? null, activeHold?.serverTime ?? null)

  useEffect(() => {
    setSectionId('')
    setQuantity(1)
    setPhase({ kind: 'browse' })
    setNotice(null)
  }, [eventId])

  useEffect(() => {
    if (phase.kind === 'holding' && remaining === 0) {
      setPhase({ kind: 'browse' })
      setNotice('Your hold expired. The seats went back to the pool.')
    }
  }, [remaining, phase.kind])

  const sections = event.data?.sections ?? []
  const selectedSection = sections.find((s) => s.id === sectionId)

  async function startPurchase() {
    if (!eventId || !sectionId) return
    setNotice(null)
    try {
      const { token, paymentToken } = await admission.mutateAsync()
      const hold = await acquire.mutateAsync({
        eventId,
        sectionId,
        quantity,
        admissionToken: token,
        // One key per purchase attempt; a retry inside this call reuses it.
        idempotencyKey: crypto.randomUUID(),
      })
      setPhase({ kind: 'holding', hold: { ...hold, paymentToken } })
    } catch (err) {
      if (!(err instanceof ApiError)) {
        setNotice('Something went wrong. Try again.')
        return
      }
      switch (err.status) {
        case 429:
          setPhase({ kind: 'waiting', retryAfter: err.retryAfter ?? 15 })
          break
        case 409:
          setNotice('Those seats just went. Pick another section or quantity.')
          break
        case 422:
          setNotice(`Limit is ${MAX_PER_ACCOUNT} tickets per account for this event.`)
          break
        case 503:
          setNotice('Ticketing is temporarily unavailable. We did not sell your seat twice.')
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
          A seat allocation exercise. Not a ticket seller. See <code>docs/adr</code>.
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
        </aside>

        <section className="content">
          {!eventId && <p className="muted">Pick an event to begin.</p>}

          {eventId && event.isLoading && <p className="muted">Loading event…</p>}
          {eventId && event.isError && <p className="error">Could not load that event.</p>}

          {event.data && phase.kind === 'browse' && (
            <SectionPicker
              event={event.data}
              sectionId={sectionId}
              quantity={quantity}
              maxPerAccount={MAX_PER_ACCOUNT}
              busy={acquire.isPending || admission.isPending}
              onSectionChange={setSectionId}
              onQuantityChange={setQuantity}
              onSubmit={startPurchase}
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
                  paymentToken={phase.hold.paymentToken ?? ''}
                  sectionName={selectedSection?.name ?? 'Section'}
                  onPaid={() => setPhase({ kind: 'paid', hold: phase.hold })}
                  onRelease={cancelHold}
                />
              ) : (
                <section className="panel" aria-live="polite">
                  <h2>You are in</h2>
                  <p>
                    {phase.hold.quantity} ticket(s) confirmed. Hold{' '}
                    <span className="mono">{phase.hold.holdId.slice(0, 8)}</span> is now sold.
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
