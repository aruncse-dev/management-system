import { useState } from 'react'
import { AlertTriangle, CalendarClock, FileText } from 'lucide-react'
import { SectionBlock, SectionChip } from '../ui'
import { ALERT_DAYS, expiryLabel, type DueItem, type Reminders } from '../lib/reminders'

type Fmt = (n: number) => string

/** Rows shown before "Show more" — the card sits under the KPIs and must stay short. */
const COLLAPSED_ROWS = 3

/** "today", "tomorrow", "3d", "2d late". */
function when(daysLeft: number): string {
  if (daysLeft < 0) return `${-daysLeft}d late`
  if (daysLeft === 0) return 'today'
  if (daysLeft === 1) return 'tomorrow'
  return `${daysLeft}d`
}

/**
 * "Coming up": renewals and premiums due in the next week, one line each, and
 * a one-line warning when the account they are paid from cannot cover them,
 * then vault ID documents expiring within 60 days (dates only, no money).
 * Renders nothing when there is nothing to say.
 */
export function RemindersCard({
  reminders,
  fmt,
  onPick,
}: {
  reminders: Reminders
  fmt: Fmt
  /** Tap a due → record the payment (the form, prefilled). Rows are plain lines without it. */
  onPick?: (item: DueItem) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const documents = reminders.documents ?? []
  if (!reminders.items.length && !reminders.lowBalance.length && !documents.length) return null

  const overdue = reminders.items.filter(i => i.daysLeft < 0).length + documents.filter(d => d.daysLeft < 0).length
  const total = reminders.items.reduce((t, i) => t + i.amount, 0)
  const rows = expanded ? reminders.items : reminders.items.slice(0, COLLAPSED_ROWS)

  return (
    <SectionBlock
      title="Coming up"
      icon={<CalendarClock size={16} />}
      right={<SectionChip tone={overdue || reminders.lowBalance.length ? 'red' : 'muted'}>{fmt(total)}</SectionChip>}
    >
      <div className="reminders">
        {reminders.lowBalance.map(a => (
          <div key={`low-${a.account}`} className="reminder-line reminder-line--alert" role="alert">
            <AlertTriangle size={14} aria-hidden />
            <span className="reminder-name">Top up {a.account}</span>
            <span className="reminder-amt">−{fmt(a.shortfall)}</span>
          </div>
        ))}
        {rows.map(i => {
          const cls = `reminder-line${i.daysLeft < 0 ? ' is-late' : i.daysLeft <= ALERT_DAYS ? ' is-soon' : ''}`
          const body = (
            <>
              <span className="reminder-name">{i.name}</span>
              <span className="reminder-when">{when(i.daysLeft)}</span>
              <span className="reminder-amt">{fmt(i.amount)}</span>
            </>
          )
          return onPick ? (
            <button
              key={i.key}
              type="button"
              className={cls}
              onClick={() => onPick(i)}
              aria-label={`Record payment: ${i.name}, ${fmt(i.amount)}, due ${when(i.daysLeft)}`}
              data-reminder={i.key}
            >
              {body}
            </button>
          ) : (
            <div key={i.key} className={cls}>
              {body}
            </div>
          )
        })}
        {/* ID documents: a date to act on, never money — no amount, not tappable. */}
        {documents.map(d => (
          <div
            key={d.key}
            className={`reminder-line reminder-line--doc${d.daysLeft < 0 ? ' is-late' : d.daysLeft <= 14 ? ' is-soon' : ''}`}
            data-reminder={d.key}
          >
            <FileText size={14} aria-hidden />
            <span className="reminder-name">{d.name}</span>
            <span className="reminder-when">{expiryLabel(d.daysLeft)}</span>
          </div>
        ))}
        {reminders.items.length > COLLAPSED_ROWS && (
          <button type="button" className="reminder-more" onClick={() => setExpanded(e => !e)} aria-expanded={expanded}>
            {expanded ? 'Show less' : `Show ${reminders.items.length - COLLAPSED_ROWS} more`}
          </button>
        )}
      </div>
    </SectionBlock>
  )
}
