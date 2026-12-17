import type { Event, Section } from '../types/api'

interface Props {
  event: Event
  sectionId: string
  quantity: number
  maxPerAccount: number
  busy: boolean
  onSectionChange: (id: string) => void
  onQuantityChange: (n: number) => void
  onSubmit: () => void
}

function fillRatio(section: Section): number {
  if (section.capacity <= 0) return 1
  return Math.min(1, (section.sold + section.held) / section.capacity)
}

export function SectionPicker({
  event,
  sectionId,
  quantity,
  maxPerAccount,
  busy,
  onSectionChange,
  onQuantityChange,
  onSubmit,
}: Props) {
  const selected = event.sections.find((s) => s.id === sectionId)
  const canSubmit = Boolean(selected) && (selected?.available ?? 0) >= quantity && !busy

  return (
    <form
      className="panel"
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit()
      }}
    >
      <h2>Sections</h2>
      <fieldset className="sections">
        <legend className="sr-only">Choose a section</legend>
        {event.sections.map((section) => {
          const disabled = section.available < 1
          return (
            <label
              key={section.id}
              className={`section ${sectionId === section.id ? 'is-selected' : ''} ${disabled ? 'is-empty' : ''}`}
            >
              <input
                type="radio"
                name="section"
                value={section.id}
                checked={sectionId === section.id}
                disabled={disabled}
                onChange={() => onSectionChange(section.id)}
              />
              <span className="section-name">{section.name}</span>
              <span className="section-mode">{section.mode === 'GA' ? 'General admission' : 'Reserved seat'}</span>
              <span className="section-count">
                {section.available} of {section.capacity} left
              </span>
              <span className="bar" aria-hidden="true">
                <span style={{ width: `${fillRatio(section) * 100}%` }} />
              </span>
            </label>
          )
        })}
      </fieldset>

      <label className="qty">
        <span>Tickets</span>
        <select
          value={quantity}
          onChange={(e) => onQuantityChange(Number(e.target.value))}
          disabled={!selected}
        >
          {Array.from({ length: maxPerAccount }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n} disabled={(selected?.available ?? 0) < n}>
              {n}
            </option>
          ))}
        </select>
      </label>

      <button type="submit" disabled={!canSubmit}>
        {busy ? 'Requesting…' : 'Get tickets'}
      </button>
      <p className="hint">
        Tickets are held for 10 minutes once assigned. Nothing is charged until you confirm.
      </p>
    </form>
  )
}
