import { useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/router'
import { Pencil } from 'lucide-react'
import { useStore, usePage } from '../store'
import { Transaction } from '../types'
import { dateKey, fd, isoDate, transactionTransferDestination } from '../utils'
import { useFormatMoney } from '../hooks/useFormatMoney'
import { useFintrackerModes } from '../context/FintrackerModesContext'
import { transactionRefHref, transactionRefKindLabel } from '../hooks/useTransactionRefOptions'
import { MNS, TXN_PAGE } from '../config'
import { api, type SearchTxnRow } from '../api'
import { idAddedAt } from '@fintracker-vault/utils'
import {
  FilterPills,
  ListStack,
  LoadingState,
  SearchField,
  SectionBlock,
  SectionChip,
  TransactionCard,
} from '../ui'
import { CatIcon } from '../ui'

/**
 * Type filters are fixed; payment modes come from the org's own sources.
 *
 * `Savings` is deliberately absent: the modal cannot create one and no row in
 * the database has that type, so the chip could only ever return nothing while
 * taking up room in a row that already scrolls. The type itself is still
 * understood everywhere it is read, for legacy rows.
 */
const TYPE_FILTERS = ['All', 'Expense', 'Income', 'Transfer'] as const

interface Props {
  onEdit: (r: Transaction) => void
  onDuplicate?: (r: Transaction) => void
}

/** Wait this long after the last keystroke before searching every month. */
const SEARCH_DEBOUNCE_MS = 300

/** `2026-11` → `Nov 2026`. */
function cycleLabel(key: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(key)
  if (!m) return key || 'Unfiled'
  return `${MNS[parseInt(m[2], 10) - 1] ?? m[2]} ${m[1]}`
}

function toneForTransaction(row: Transaction): 'green' | 'red' | 'amber' | 'navy' {
  if (row.t === 'Income') return 'green'
  // A legacy `Savings` row is money moved into a pot, which analytics subtracts
  // from net exactly like an outflow. Rendering it green said the opposite.
  if (row.t === 'Transfer' || row.t === 'Savings') return 'amber'
  if (row.t === 'Expense') return 'red'
  return 'navy'
}

/** `DD-MMM-YY` → `Sun 6 Sep`, falling back to the raw string. */
function dayLabel(gasDate: string): string {
  const iso = isoDate(gasDate)
  if (!iso) return fd(gasDate)
  const d = new Date(iso + 'T00:00:00')
  if (!Number.isFinite(d.getTime())) return fd(gasDate)
  return `${d.toLocaleString('en-US', { weekday: 'short' })} ${d.getDate()} ${d.toLocaleString('en-US', { month: 'short' })}`
}

/**
 * Transaction list.
 *
 * Rows use `TransactionCard variant="row"` rather than the three-stat grid: in a
 * list of a hundred entries the Amount / Type / Date headers are identical on
 * every row, so they are noise. Type is carried by the tone and the sign, date
 * by the day header — which also earns its place by showing the day's net.
 */
export default function Transactions({ onEdit, onDuplicate }: Props) {
  const router = useRouter()
  const { state, dispatch } = useStore()
  const fmt = useFormatMoney()
  const { rows, total, shown } = usePage()
  const { paymentModeOptions } = useFintrackerModes()
  const rem = total - shown
  /** Search this cycle (instant, local) or every month (server). */
  const [scope, setScope] = useState<'cycle' | 'all'>('cycle')
  const [found, setFound] = useState<SearchTxnRow[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')

  const query = state.search.trim()
  const allMonths = scope === 'all' && query.length >= 2

  // Debounced so typing "vegetables" is one request, not ten. Re-run when the
  // open cycle's rows change, so an edit made from a result shows up in it.
  useEffect(() => {
    if (!allMonths) {
      setFound(null)
      setSearchError('')
      return
    }
    let cancelled = false
    setSearching(true)
    const t = setTimeout(() => {
      api
        .searchTransactions(query)
        .then(r => {
          if (cancelled) return
          setFound(r)
          setSearchError('')
        })
        .catch(e => {
          if (!cancelled) setSearchError(e instanceof Error ? e.message : 'Search failed')
        })
        .finally(() => {
          if (!cancelled) setSearching(false)
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [allMonths, query, state.rows])

  // Real modes, not a hardcoded list that drifts every time a source is added.
  const filters = useMemo(
    () => [...TYPE_FILTERS, ...paymentModeOptions],
    [paymentModeOptions],
  )

  /** Rows grouped into days, newest first, each with its own signed total. */
  const days = useMemo(() => groupDays(rows), [rows])

  /** Cross-month results, grouped by the cycle they are filed under. */
  const foundMonths = useMemo(() => {
    if (!found) return []
    const buckets = new Map<string, SearchTxnRow[]>()
    for (const r of found) {
      const list = buckets.get(r.monthYear)
      if (list) list.push(r)
      else buckets.set(r.monthYear, [r])
    }
    // Within a cycle: newest date first, then most recently added (see `idAddedAt`).
    const byDateThenAdded = (a: SearchTxnRow, b: SearchTxnRow) =>
      dateKey(b.date) - dateKey(a.date) || idAddedAt(b.id) - idAddedAt(a.id)
    return [...buckets.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([key, items]) => ({ key, items: [...items].sort(byDateThenAdded) }))
  }, [found])

  /** What is hiding rows right now, in words, for the empty state. */
  const activeFilters = [
    query ? `“${query}”` : '',
    state.filter !== 'All' ? state.filter : '',
    state.catFilter ? state.catFilter : '',
  ].filter(Boolean)

  function clearFilters() {
    dispatch({ type: 'SET_SEARCH', payload: '' })
    dispatch({ type: 'SET_FILTER', payload: 'All' })
  }

  function card(r: Transaction, showDate = false) {
    const isIn = r.t === 'Income' || r.t === 'Savings'
    const isTransfer = r.t === 'Transfer'
    const dest = isTransfer ? transactionTransferDestination(r) : ''
    // A linked row can jump to the module it was mirrored into.
    const refHref =
      r.refKind && r.refId ? transactionRefHref({ kind: r.refKind, id: r.refId }) : undefined
    // "Category · Mode": the two facts a row needs beyond its name and amount.
    // Date is carried by the day header (or, across months, shown first).
    const meta = [
      showDate ? fd(r.date) : '',
      isTransfer ? 'Transfer' : r.c || '—',
      isTransfer && dest ? `${r.m} → ${dest}` : r.m || '—',
    ]
      .filter(Boolean)
      .join(' · ')
    return (
      <TransactionCard
        key={r.id}
        variant="row"
        title={isTransfer && dest ? `${r.m} → ${dest}` : r.desc?.trim() || r.c || 'Untitled'}
        meta={meta}
        amount={`${isTransfer ? '↔ ' : isIn ? '+' : '−'}${fmt(r.a)}`}
        tone={toneForTransaction(r)}
        icon={<CatIcon cat={r.c} size={14} />}
        onClick={() => onEdit(r)}
        refHref={refHref}
        refLabel={r.refKind ? `Open in ${transactionRefKindLabel(r.refKind)}` : undefined}
        onRefOpen={refHref ? () => void router.push(refHref) : undefined}
        onDuplicate={onDuplicate ? () => onDuplicate(r) : undefined}
      />
    )
  }

  return (
    <div className="pg ui-kit-page-shell monthly-subpage">
      <SectionBlock
        title="Transactions"
        icon={<Pencil size={14} />}
        subtitle={state.catFilter ? `Filtered to ${state.catFilter}` : undefined}
        right={
          <SectionChip>
            {allMonths ? (found ? `${found.length}${found.length >= 200 ? '+' : ''} found` : '…') : `${shown} / ${total}`}
          </SectionChip>
        }
      >
        <div className="ui-stack">
          <SearchField
            value={state.search}
            placeholder={scope === 'all' ? 'Search all months' : 'Search description, category or mode'}
            onChange={(v) => dispatch({ type: 'SET_SEARCH', payload: v })}
            onClear={() => dispatch({ type: 'SET_SEARCH', payload: '' })}
          />
          <div className="txn-scope" role="radiogroup" aria-label="Search in">
            {(['cycle', 'all'] as const).map(k => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={scope === k}
                className={`ui-kit-filter-pill${scope === k ? ' active' : ''}`}
                onClick={() => setScope(k)}
              >
                {k === 'cycle' ? `${state.month} ${state.year}` : 'All months'}
              </button>
            ))}
          </div>
          {!allMonths && (
            <FilterPills
              items={filters}
              active={state.catFilter || state.filter}
              onChange={(id) => {
                if (state.catFilter) dispatch({ type: 'SET_CAT_FILTER', payload: '' })
                dispatch({ type: 'SET_FILTER', payload: id })
              }}
              onClear={state.catFilter ? () => dispatch({ type: 'SET_CAT_FILTER', payload: '' }) : undefined}
            />
          )}
        </div>
      </SectionBlock>

      {allMonths ? (
        searchError ? (
          <div className="lb" role="alert">⚠ {searchError}</div>
        ) : !found ? (
          <LoadingState variant="section" />
        ) : found.length === 0 ? (
          <div className="txn-empty" data-testid="txn-empty">
            <div>Nothing matches “{query}” in any month.</div>
            <button type="button" className="btn btn-sm btn-cancel" onClick={clearFilters}>Clear search</button>
          </div>
        ) : (
          <div className="ui-stack" data-testid="search-results" aria-busy={searching}>
            {foundMonths.map(mo => (
              <div key={mo.key} data-month={mo.key}>
                <div className="ui-kit-txn-daybar">
                  <span>{cycleLabel(mo.key)}</span>
                  <strong>{mo.items.length}</strong>
                </div>
                <ListStack>{mo.items.map(r => card(r, true))}</ListStack>
              </div>
            ))}
            {found.length >= 200 && (
              <div className="lb">Showing the newest 200 — type more to narrow it down.</div>
            )}
          </div>
        )
      ) : state.loading ? (
        <LoadingState variant="section" />
      ) : rows.length === 0 ? (
        activeFilters.length ? (
          <div className="txn-empty" data-testid="txn-empty">
            <div>
              No entries match {activeFilters.join(' + ')} in {state.month} {state.year}.
            </div>
            <div className="txn-empty-actions">
              <button type="button" className="btn btn-sm btn-cancel" onClick={clearFilters}>Clear filters</button>
              {query && scope === 'cycle' && (
                <button type="button" className="btn btn-sm btn-cancel" onClick={() => setScope('all')}>
                  Search all months
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="txn-empty" data-testid="txn-empty">
            <div>No entries in {state.month} {state.year} yet. Tap + to add one.</div>
          </div>
        )
      ) : (
        <div className="ui-stack">
          {days.map((day) => (
            <div key={day.date}>
              <div className="ui-kit-txn-daybar">
                <span>{dayLabel(day.date)}</span>
                <strong>
                  {day.net < 0 ? '−' : day.net > 0 ? '+' : ''}
                  {fmt(Math.abs(day.net))}
                </strong>
              </div>
              <ListStack>{day.items.map(r => card(r))}</ListStack>
            </div>
          ))}
        </div>
      )}

      {!allMonths && rem > 0 && (
        <button
          className="btn"
          style={{ width: '100%', marginTop: 0, background: 'var(--navy-lt)', color: 'var(--navy)' }}
          onClick={() => dispatch({ type: 'SET_TXN_PAGE', payload: state.txnPage + 1 })}
        >
          + Show {Math.min(rem, TXN_PAGE)} more ({rem} remaining)
        </button>
      )}
    </div>
  )
}

/** Rows grouped into days, newest first, each with its own signed total. */
function groupDays(rows: Transaction[]) {
  const buckets = new Map<string, Transaction[]>()
  for (const r of rows) {
    const list = buckets.get(r.date)
    if (list) list.push(r)
    else buckets.set(r.date, [r])
  }
  return [...buckets.entries()]
    .sort((a, b) => dateKey(b[0]) - dateKey(a[0]))
    .map(([date, items]) => ({
      date,
      items,
      // Transfers move money without changing the day's position, so they
      // are left out of the total rather than counted twice.
      net: items.reduce(
        (sum, r) => (r.t === 'Transfer' ? sum : r.t === 'Income' ? sum + r.a : sum - r.a),
        0,
      ),
    }))
}
