interface Props {
  retryAfter: number
  message: string
  onRetry: () => void
}

export function WaitingRoom({ retryAfter, message, onRetry }: Props) {
  return (
    <section className="panel waiting" aria-live="polite">
      <h2>You are in the queue</h2>
      <p>{message}</p>
      <p className="muted">
        Everyone in your arrival window gets an equal chance. Requesting faster will not move you
        ahead, and reloading will not reset your place.
      </p>
      <button onClick={onRetry}>Check again (suggested in {retryAfter}s)</button>
    </section>
  )
}
