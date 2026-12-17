import { formatDuration } from '../lib/time'

interface Props {
  remainingMs: number | null
}

export function HoldTimer({ remainingMs }: Props) {
  if (remainingMs === null) return null
  const urgent = remainingMs <= 60_000

  return (
    <p className={`timer ${urgent ? 'is-urgent' : ''}`} aria-live="polite">
      Seats held for <strong>{formatDuration(remainingMs)}</strong>
    </p>
  )
}
