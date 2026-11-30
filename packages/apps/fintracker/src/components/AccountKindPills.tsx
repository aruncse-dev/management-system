import { ACCOUNT_KINDS } from '../config'

/** `''` means no filter — every kind shown. */
export type AccountKindFilter = string

/**
 * Account-kind filter.
 *
 * Labels only. The amounts used to ride on these chips, which made a control
 * you tap to filter double as a figure you read — the two jobs want different
 * shapes, so the money lives in the Savings overview tiles instead.
 *
 * Only kinds that actually have an account are offered. An FD chip on a book
 * with no FD is a chip that can only ever return nothing, the same mistake the
 * Transactions type filter already documents about its absent `Savings` pill.
 *
 * Deliberately reuses `ui-kit-filter-row` / `ui-kit-filter-pill` rather than
 * `FilterPills` itself: that component takes plain strings, and these map a
 * label back to a stored key.
 */
export function AccountKindPills({
  kinds,
  active,
  onChange,
  allLabel = 'All',
}: {
  /** Kind values present in the data, in any order. */
  kinds: readonly string[]
  active: AccountKindFilter
  onChange: (kind: AccountKindFilter) => void
  allLabel?: string
}) {
  const present = ACCOUNT_KINDS.filter(k => kinds.includes(k.value))
  // One kind is no choice at all, so the row would only take up space.
  if (present.length < 2) return null

  return (
    <div className="ui-kit-filter-row">
      <button
        type="button"
        className={`ui-kit-filter-pill${active === '' ? ' active' : ''}`}
        onClick={() => onChange('')}
      >
        {allLabel}
      </button>
      {present.map(k => (
        <button
          key={k.value}
          type="button"
          className={`ui-kit-filter-pill${active === k.value ? ' active' : ''}`}
          onClick={() => onChange(k.value)}
        >
          {k.label}
        </button>
      ))}
    </div>
  )
}

/** The distinct kinds present, for the filter chips. */
export function kindsPresent(rows: readonly { accountKind?: string }[]): string[] {
  return [...new Set(rows.map(r => r.accountKind || 'savings_bank'))]
}
