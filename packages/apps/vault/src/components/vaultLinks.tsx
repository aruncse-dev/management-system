import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useRouter } from 'next/router'
import { ChevronRight } from 'lucide-react'
import { api, type DocumentRow, type PersonRow, type RawBankingRow, type RawInsuranceRow, type RawVaultAppRow } from '../api'
import { runAfterSheetsClose } from '../ui'
import { indiaToday } from '@fintracker-vault/utils'

/**
 * Cross-links between vault records: a detail sheet on one page opens the
 * detail sheet of a record on another page (`/vaultdocuments?open=<id>`).
 *
 * Only list data travels here — has_* flags, last-four digits, names — never a
 * secret. Search and links never look at a password, MPIN, account number or
 * document number.
 */

export type VaultKind = 'bank' | 'app' | 'policy' | 'document' | 'person'

export const VAULT_KIND_PATH: Record<VaultKind, string> = {
  bank: '/vault',
  app: '/vaultapps',
  policy: '/vaultinsurance',
  document: '/vaultdocuments',
  person: '/vaultpersons',
}

/** Open another record's detail sheet, on its own page. Closes the current sheet first so Back returns here. */
export function useOpenVaultItem() {
  const router = useRouter()
  return useCallback(
    (kind: VaultKind, id: string) => {
      const href = `${VAULT_KIND_PATH[kind]}?open=${encodeURIComponent(id)}`
      runAfterSheetsClose(() => {
        void router.push(href)
      })
    },
    [router],
  )
}

/**
 * `?open=<id>` on this page: once the rows are loaded, drop the parameter from
 * the address (so the sheet's own Back entry sits on a clean URL) and open
 * that record. `open` returns false when no row matches.
 */
export function useOpenParam(ready: boolean, open: (id: string) => boolean | void) {
  const router = useRouter()
  const openRef = useRef(open)
  openRef.current = open
  const raw = router.query.open
  const id = typeof raw === 'string' ? raw : ''
  useEffect(() => {
    if (!ready || !id) return
    // Not cancelled when `id` changes: the replace itself clears it.
    const target = id
    void router.replace(router.pathname, undefined, { shallow: true }).then(() => {
      openRef.current(target)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, id])
}

export type VaultIndex = {
  banks: RawBankingRow[]
  apps: RawVaultAppRow[]
  policies: RawInsuranceRow[]
  persons: PersonRow[]
  documents: DocumentRow[]
}

const EMPTY_INDEX: VaultIndex = { banks: [], apps: [], policies: [], persons: [], documents: [] }

/**
 * Every vault list, for links and search. The API's GET cache (in memory, 60 s)
 * means pages that already loaded a list don't fetch it twice.
 */
export function useVaultIndex(enabled = true) {
  const [index, setIndex] = useState<VaultIndex>(EMPTY_INDEX)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [version, setVersion] = useState(0)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    setLoading(true)
    setError('')
    // One list failing must not blank the others.
    const safe = <T,>(p: Promise<T[]>) => p.catch(() => [] as T[])
    void Promise.all([
      safe(api.getBankingEntries()),
      safe(api.getApps()),
      safe(api.getInsuranceEntries()),
      safe(api.getPersons()),
      safe(api.getDocuments()),
    ])
      .then(([banks, apps, policies, persons, documents]) => {
        if (!cancelled) setIndex({ banks, apps, policies, persons, documents })
      })
      .catch(e => {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load the vault')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [enabled, version])

  const reload = useCallback(() => setVersion(v => v + 1), [])
  return { index, loading, error, reload }
}

export function sameName(a: string | undefined | null, b: string | undefined | null): boolean {
  const n = (s: string | undefined | null) => (s || '').trim().toLowerCase().replace(/\s+/g, ' ')
  return Boolean(n(a)) && n(a) === n(b)
}

/** A person's links across the vault. Bank accounts match on the holder's name (no person link in the data). */
export function personLinks(person: PersonRow, index: VaultIndex) {
  const id = person.person_uuid
  return {
    documents: index.documents.filter(d => d.person_uuid === id),
    holds: index.policies.filter(p => p.person_uuid === id),
    covered: index.policies.filter(p => (p.member_uuids || []).includes(id)),
    nominee: index.policies.filter(p => (p.nominee_uuids || []).includes(id)),
    banks: index.banks.filter(b => sameName(b.account_holder_name, person.name)),
  }
}

// ---------------------------------------------------------------- dates

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `YYYY-MM-DD` (or a stored timestamp starting with one) → "12 Mar 2027"; '' when unreadable. */
export function fmtDay(iso: string | undefined | null): string {
  const m = (iso || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return ''
  const mi = parseInt(m[2], 10) - 1
  if (mi < 0 || mi > 11) return ''
  return `${parseInt(m[3], 10)} ${MONTHS[mi]} ${m[1]}`
}

function daysFromToday(iso: string, today: string): number {
  const p = (s: string) => {
    const [y, mo, d] = s.split('-').map(Number)
    return Date.UTC(y, (mo || 1) - 1, d || 1)
  }
  return Math.round((p(iso) - p(today)) / 86_400_000)
}

export type ExpiryInfo = {
  iso: string
  /** Negative once expired. */
  days: number
  /** "Expired 3 days ago", "Expires today", "Expires in 20 days", "Expires 12 Mar 2027". */
  label: string
  tone: 'red' | 'amber' | 'muted'
}

/** Documents are flagged this far ahead; a passport renewal takes weeks. */
export const EXPIRY_SOON_DAYS = 60

/** How a document's expiry reads, in words (never colour alone). Null when there's no readable date. */
export function expiryInfo(expiry: string | undefined | null, today = indiaToday()): ExpiryInfo | null {
  const m = (expiry || '').trim().match(/^(\d{4}-\d{2}-\d{2})/)
  if (!m) return null
  const iso = m[1]
  const days = daysFromToday(iso, today)
  if (days < 0) {
    const n = -days
    return { iso, days, label: `Expired ${n} day${n === 1 ? '' : 's'} ago`, tone: 'red' }
  }
  if (days === 0) return { iso, days, label: 'Expires today', tone: 'red' }
  if (days <= EXPIRY_SOON_DAYS) {
    return { iso, days, label: `Expires in ${days} day${days === 1 ? '' : 's'}`, tone: days <= 30 ? 'red' : 'amber' }
  }
  return { iso, days, label: `Expires ${fmtDay(iso)}`, tone: 'muted' }
}

// ---------------------------------------------------------------- UI

/** A labelled list of links in a detail sheet ("Documents", "Bank accounts"…). Renders nothing when empty. */
export function LinkSection({ title, children, count, showCount = true }: { title: string; children: ReactNode; count: number; showCount?: boolean }) {
  if (!count) return null
  return (
    <div className="vault-links" style={{ display: 'grid', gap: 6 }}>
      <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em', padding: '0 2px' }}>
        {title}{showCount ? <span style={{ fontWeight: 550 }}> · {count}</span> : null}
      </div>
      <div style={{ display: 'grid', border: '1px solid var(--border)', borderRadius: 12, background: 'var(--card)', overflow: 'hidden' }}>
        {children}
      </div>
    </div>
  )
}

/** One tappable row: icon, name, a muted second line, chevron. */
export function LinkRow({
  icon,
  title,
  sub,
  onClick,
  testId,
}: {
  icon?: ReactNode
  title: string
  sub?: string
  onClick: () => void
  testId?: string
}) {
  return (
    <button type="button" className="vault-link-row" onClick={onClick} data-testid={testId}>
      {icon ? <span className="vault-link-row-icon" aria-hidden>{icon}</span> : null}
      <span className="vault-link-row-body">
        <span className="vault-link-row-title">{title}</span>
        {sub ? <span className="vault-link-row-sub">{sub}</span> : null}
      </span>
      <ChevronRight size={16} aria-hidden className="vault-link-row-chev" />
    </button>
  )
}

/** One read-only field in a detail sheet: the same label/value box every vault sheet uses. */
export function DetailField({ label, value, action, wide }: { label: string; value: ReactNode; action?: ReactNode; wide?: boolean }) {
  return (
    <div
      className="vault-detail-field"
      style={{ display: 'grid', gap: 8, alignContent: 'start', padding: 12, border: '1px solid var(--border)', borderRadius: 12, background: 'var(--card)', minWidth: 0, ...(action || wide ? { gridColumn: '1 / -1' } : {}) }}
    >
      <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em' }}>{label}</div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ color: 'var(--text)', fontWeight: 550, wordBreak: 'break-word', overflowWrap: 'anywhere', minWidth: 0, whiteSpace: 'pre-wrap' }}>{value}</div>
        {action}
      </div>
    </div>
  )
}

/** The two-column grid detail fields sit in. */
export function DetailGrid({ children }: { children: ReactNode }) {
  return <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>{children}</div>
}

/**
 * The one detail-sheet footer: Delete on the left, then Close and Edit.
 * Every vault record opens read-only first; Edit is always in the same place.
 */
export function DetailFooter({
  onEdit,
  onClose,
  deleteButton,
}: {
  onEdit: () => void
  onClose: () => void
  deleteButton?: ReactNode
}) {
  return (
    <div className="ui-kit-modal-actions">
      <div className="ui-kit-modal-actions-left">{deleteButton}</div>
      <div className="ui-kit-modal-actions-right">
        <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={onClose}>
          Close
        </button>
        <button type="button" className="ui-kit-btn ui-kit-btn--solid" onClick={onEdit}>
          Edit
        </button>
      </div>
    </div>
  )
}

/** Soft action buttons at the top of a detail sheet (Open app, View e-card, Copy details…). */
export function DetailActions({ children }: { children: ReactNode }) {
  return <div className="vault-detail-actions" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>{children}</div>
}
