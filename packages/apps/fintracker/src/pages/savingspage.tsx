import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { idAddedAt, indiaToday, localIsoDate } from '@fintracker-vault/utils'
import { Plus, LayoutDashboard, List, BarChart3, Wallet, Search, ArrowUpRight, ArrowDownRight, Repeat2, ChevronLeft, ChevronRight, CalendarDays } from 'lucide-react'
import { api, RawSavingsRow, type AccountRow } from '../api'
import { ACCOUNT_KINDS, CATEGORIES, THEME_COLORS, accountKindMeta } from '../config'
import { AccountKindPills, kindsPresent } from '../components/AccountKindPills'
import { mergeCategoriesWithBudgetNames } from '../utils'
import { isMirroredRow, MIRRORED_ROW_BADGE, MIRRORED_ROW_NOTE } from '../lib/mirroredRows'
import { useMoneyFormatting } from '../hooks/useFormatMoney'
import { useStore } from '../store'
import { BalanceRow, OptionCombobox, CatIcon, FormField, KpiCard, KpiGrid, ListStack, LoadingState, ModalActions, ModalShell, SearchField, SectionBlock, SectionChip, Spacer, TransactionCard } from '../ui'

type SavingsType = 'Income' | 'Expense' | 'Transfer'
type SavingsTab = 'dashboard' | 'transactions'

type SavingsAccount = {
  id: string
  name: string
  /** `savings_bank` | `rd` | `fd` | `cash` | `other` — grouping only. */
  kind: string
  /** `YYYY-MM-DD` once closed; null while open. */
  closedOn: string | null
  /** Recurring-deposit terms; present only when this account is an RD. */
  rd?: { instalment: number; day: number | null; months: number | null; startDate: string | null; maturityAmount: number | null }
}

export interface SavingsPageConfig {
  sheetName: string
  /** Legacy sheets: name-only list (id = name). Prefer DB accounts when omitted. */
  accounts?: readonly string[]
  title: string
  addButtonTitle?: string
}

interface SavingsEntry {
  id: string
  date: string
  account: string
  accountName: string
  amount: number
  desc: string
  type: SavingsType
  toAccount?: string
  toAccountName?: string
  category?: string
}

interface SavingsFormState {
  date: string
  account: string
  amount: string
  desc: string
  type: SavingsType
  toAccount: string
  category: string
}

/** Today in India, whatever zone the device is set to — same default as a transaction. */
function todayISO() {
  return indiaToday()
}

/**
 * What each stored type is called on screen.
 *
 * The ledger keeps INCOME / EXPENSE / TRANSFER (shared with the register and the
 * server). In a savings book those read as money arriving, leaving, or moving
 * between two pots, so the form and chips say that instead. Labels only — the
 * stored value never changes.
 */
const TYPE_LABEL: Record<SavingsType, string> = { Income: 'Deposit', Expense: 'Withdraw', Transfer: 'Transfer' }
/** Plural, for the filter chips. */
const TYPE_CHIP_LABEL: Record<SavingsType, string> = { Income: 'Deposits', Expense: 'Withdrawals', Transfer: 'Transfers' }
/** Singular noun, for a row with no description. */
const TYPE_NOUN: Record<SavingsType, string> = { Income: 'Deposit', Expense: 'Withdrawal', Transfer: 'Transfer' }
const SAVINGS_TYPES: readonly SavingsType[] = ['Income', 'Expense', 'Transfer']

/** `"1,250.50"` / `"₹ 500"` → a number; NaN when it is not one. */
function parseAmountInput(raw: string): number {
  const clean = String(raw ?? '').replace(/[,\s₹]/g, '')
  if (!/^\d*\.?\d+$|^\d+\.$/.test(clean)) return NaN
  return parseFloat(clean)
}

/**
 * Same-day order: most recently added first.
 *
 * New rows carry a time-ordered id (see `newClientId`). A row mirrored from a
 * transaction is `txn:<that transaction's id>`, which is just as telling once
 * the prefix is off. Older random ids read 0 and keep their order below.
 */
function addedAt(id: string): number {
  return idAddedAt(id.startsWith('txn:') ? id.slice(4) : id)
}

/** `2026-11-08` → `Sun 8 Nov` — day before month, India style (plus the year when it is not this year). */
function dayLabel(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  if (!y || !m || !d) return iso
  const date = new Date(y, m - 1, d)
  // en-US names, like the Transactions day headers: en-IN abbreviates September as "Sept".
  const label = `${date.toLocaleString('en-US', { weekday: 'short' })} ${d} ${date.toLocaleString('en-US', { month: 'short' })}`
  return String(y) === todayISO().slice(0, 4) ? label : `${label} ${y}`
}

/**
 * `YYYY-MM` for a stored entry date.
 *
 * Goes through `toDateInput` rather than slicing directly: legacy rows carry
 * `DD-MMM-YY`, and slicing one of those would bucket it under the year.
 */
function monthKeyOf(dateStr: string): string {
  return toDateInput(dateStr).slice(0, 7)
}

function currentMonthKey(): string {
  return todayISO().slice(0, 7)
}

/** `2026-09` → `Sep 2026`. */
function monthKeyLabel(key: string): string {
  const [y, m] = key.split('-').map(Number)
  if (!y || !m) return key
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
}

function shiftMonthKey(key: string, by: 1 | -1): string {
  const [y, m] = key.split('-').map(Number)
  const d = new Date(y, (m - 1) + by, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

/** A maturity two years out only needs the month, not the day. */
function monthYearLabel(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
}

function toDateInput(dateStr: string): string {
  const clean = String(dateStr ?? '').trim().split('T')[0]
  const ymd = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (ymd) return `${ymd[1]}-${ymd[2]}-${ymd[3]}`

  const dmmy = clean.match(/^(\d{2})-([A-Za-z]{3})-(\d{2})$/)
  if (dmmy) {
    const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
    const monthIndex = months.indexOf(dmmy[2].toLowerCase())
    if (monthIndex !== -1) {
      return `${String(2000 + parseInt(dmmy[3], 10)).padStart(4, '0')}-${String(monthIndex + 1).padStart(2, '0')}-${dmmy[1]}`
    }
  }

  const parsed = new Date(clean)
  if (!isNaN(parsed.getTime())) {
    const y = String(parsed.getUTCFullYear()).padStart(4, '0')
    const m = String(parsed.getUTCMonth() + 1).padStart(2, '0')
    const d = String(parsed.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return todayISO()
}

function accountsFromRows(rows: AccountRow[]): SavingsAccount[] {
  return rows
    .filter(a => a.isActive !== false && (a.usedFor === 'savings' || a.usedFor === 'both'))
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name))
    .map(a => ({
      id: a.id,
      name: a.name,
      kind: a.accountKind || 'savings_bank',
      closedOn: a.closedOn ?? null,
      rd:
        a.rdInstalment != null && a.rdInstalment > 0
          ? {
              instalment: a.rdInstalment,
              day: a.rdDay ?? null,
              months: a.rdMonths ?? null,
              startDate: a.rdStartDate ?? null,
              maturityAmount: a.rdMaturityAmount ?? null,
            }
          : undefined,
    }))
}

function accountsFromLegacyNames(names: readonly string[]): SavingsAccount[] {
  return names.map(n => ({ id: n, name: n, kind: 'savings_bank', closedOn: null }))
}

function makeEmptyForm(accounts: readonly SavingsAccount[]): SavingsFormState {
  // A closed account still renders its history, but new money must not land in
  // one — so the form seeds from the open accounts only.
  const open = accounts.filter(a => !a.closedOn)
  return {
    date: todayISO(),
    account: open[0]?.id ?? accounts[0]?.id ?? '',
    amount: '',
    desc: '',
    type: 'Income',
    toAccount: open[1]?.id ?? open[0]?.id ?? accounts[0]?.id ?? '',
    category: 'Others',
  }
}

/**
 * A copy of `entry` for the add form: no id, dated today.
 *
 * Same rule as the Transactions duplicate (`monthly.tsx`), and simpler here
 * because savings dates are already ISO — there is no `DD-MMM-YY` round trip to
 * get wrong. Everything else carries over, including the account and category.
 */
function duplicateOf(entry: SavingsEntry, accounts: readonly SavingsAccount[]): SavingsFormState {
  return {
    date: todayISO(),
    account: entry.account,
    amount: String(entry.amount),
    desc: entry.desc,
    type: entry.type,
    // Same fallback as the edit form: a non-transfer carries no destination, so
    // seed a real one rather than '' — otherwise switching the copy to Transfer
    // posts a blank target and the server rejects it.
    toAccount: entry.toAccount ?? accounts.find(a => !a.closedOn && a.id !== entry.account)?.id ?? '',
    category: entry.category ?? 'Others',
  }
}

function resolveStoredAccountId(
  stored: string,
  displayName: string | undefined,
  accounts: readonly SavingsAccount[],
): string | null {
  const key = stored.trim()
  if (!key) return null
  const byId = accounts.find(a => a.id === key)
  if (byId) return byId.id
  const byName = accounts.find(a => a.name === key || (displayName && a.name === displayName))
  if (byName) return byName.id
  return null
}

function accountNameById(accounts: readonly SavingsAccount[], id: string, fallback?: string): string {
  return accounts.find(a => a.id === id)?.name ?? fallback ?? id
}

function parseRow(raw: RawSavingsRow, accounts: readonly SavingsAccount[]): SavingsEntry | null {
  const type = String(raw.type ?? '').trim().toUpperCase()
  if (type !== 'INCOME' && type !== 'EXPENSE' && type !== 'TRANSFER') return null
  const amount = parseFloat(String(raw.amount))
  if (isNaN(amount) || amount <= 0) return null

  const accountId = resolveStoredAccountId(String(raw.account ?? ''), raw.accountName, accounts)
  if (!accountId) return null

  const entry: SavingsEntry = {
    id: raw.id,
    date: String(raw.date ?? '').trim(),
    account: accountId,
    accountName: raw.accountName?.trim() || accountNameById(accounts, accountId, String(raw.account ?? '')),
    amount,
    desc: String(raw.desc ?? '').trim(),
    type: (type === 'INCOME' ? 'Income' : type === 'EXPENSE' ? 'Expense' : 'Transfer') as SavingsType,
    category: type === 'EXPENSE' ? (String(raw.category ?? '').trim() || 'Others') : undefined,
  }

  if (type === 'TRANSFER' && raw.toAccount) {
    const toId = resolveStoredAccountId(String(raw.toAccount), raw.toAccountName, accounts)
    if (toId) {
      entry.toAccount = toId
      entry.toAccountName = raw.toAccountName?.trim() || accountNameById(accounts, toId, String(raw.toAccount))
    }
  }
  return entry
}

function computeBalances(entries: SavingsEntry[], accounts: readonly SavingsAccount[]): Record<string, number> {
  const balances = Object.fromEntries(accounts.map(a => [a.id, 0])) as Record<string, number>
  for (const e of entries) {
    if (e.type === 'Income') balances[e.account] = (balances[e.account] || 0) + e.amount
    if (e.type === 'Expense') balances[e.account] = (balances[e.account] || 0) - e.amount
    if (e.type === 'Transfer') {
      balances[e.account] = (balances[e.account] || 0) - e.amount
      if (e.toAccount) balances[e.toAccount] = (balances[e.toAccount] || 0) + e.amount
    }
  }
  return balances
}

export default function SavingsPage({
  sheetName = 'Savings',
  accounts: accountsProp,
  title = 'Savings',
  addButtonTitle,
}: SavingsPageConfig) {
  const { state: appState } = useStore()
  const { format: fmt, zeroPlaceholder } = useMoneyFormatting()
  /** A balance with its sign: `−₹1,200`, `₹3,800`. */
  const signedFmt = useCallback((n: number) => `${n < 0 ? '−' : ''}${fmt(Math.abs(n))}`, [fmt])
  const [apiAccounts, setApiAccounts] = useState<SavingsAccount[]>([])
  const [accountsLoading, setAccountsLoading] = useState(!accountsProp)

  const accounts = useMemo(
    () => (accountsProp ? accountsFromLegacyNames(accountsProp) : apiAccounts),
    [accountsProp, apiAccounts],
  )
  const savingsExpenseCategories = useMemo(
    () => mergeCategoriesWithBudgetNames(CATEGORIES, appState.budget),
    [appState.budget],
  )
  const [entries, setEntries] = useState<SavingsEntry[]>([])
  const [loading, setLoading] = useState(true)
  /** A load failure, shown on the page. */
  const [error, setError] = useState('')
  /** A save / delete / validation failure, shown inside the open sheet. */
  const [formError, setFormError] = useState('')
  const [activeTab, setActiveTab] = useState<SavingsTab>('dashboard')
  const [typeFilter, setTypeFilter] = useState<string>('All')
  /** The month both tabs are looking at. Balances stay lifetime; flows are monthly. */
  const [monthKey, setMonthKey] = useState<string>(currentMonthKey)
  /** `''` shows every account kind. */
  const [kindFilter, setKindFilter] = useState('')
  /** Entries narrowed to one account (tapped on the dashboard); `''` for all. */
  const [accountFilter, setAccountFilter] = useState('')
  const [search, setSearch] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [editEntry, setEditEntry] = useState<SavingsEntry | null>(null)
  const [form, setForm] = useState<SavingsFormState>(() => makeEmptyForm(accountsProp ? accountsFromLegacyNames(accountsProp) : []))
  /** The form as it opened, so Back / a backdrop tap can ask before discarding edits. */
  const initialForm = useRef<string>('')
  const amountRef = useRef<HTMLInputElement>(null)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [delConfirm, setDelConfirm] = useState(false)

  useEffect(() => {
    if (accountsProp) return
    let cancelled = false
    ;(async () => {
      setAccountsLoading(true)
      try {
        const list = await api.getAccountsList()
        if (cancelled) return
        setApiAccounts(accountsFromRows(list))
      } catch {
        if (!cancelled) setApiAccounts([])
      } finally {
        if (!cancelled) setAccountsLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [accountsProp])

  useEffect(() => {
    if (accounts.length === 0) return
    setForm(f => {
      if (f.account && accounts.some(a => a.id === f.account)) return f
      return makeEmptyForm(accounts)
    })
  }, [accounts])

  const loadData = useCallback(async () => {
    if (accounts.length === 0) return
    setLoading(true)
    setError('')
    try {
      const rows = await api.getSavings(sheetName)
      setEntries(rows.map(row => parseRow(row, accounts)).filter((e): e is SavingsEntry => e !== null))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load')
    } finally {
      setLoading(false)
    }
  }, [accounts, sheetName])

  useEffect(() => {
    void loadData()
  }, [loadData])

  // The amount is the one field every entry needs and the first one typed.
  // Not on edit: opening a row to read it should not pop the keyboard.
  useEffect(() => {
    if (!modalOpen || editEntry) return
    const t = setTimeout(() => amountRef.current?.focus(), 30)
    return () => clearTimeout(t)
  }, [modalOpen, editEntry])

  const balances = useMemo(() => computeBalances(entries, accounts), [accounts, entries])
  /**
   * Money saved, which is what the page is asked for first.
   *
   * Open accounts only. A closed account can still carry a residual — a few
   * rupees of interest credited after the FD was drawn — and counting that as
   * saved would be a lie. It is not hidden either: the Closed group below
   * shows the same figure, so the two still add up to the ledger total.
   */
  const availableBalance = useMemo(
    () => accounts.filter(a => !a.closedOn).reduce((s, a) => s + (balances[a.id] || 0), 0),
    [accounts, balances],
  )

  /** Entries dated inside the selected month, whatever the search box says. */
  const monthEntries = useMemo(
    () => entries.filter(e => monthKeyOf(e.date) === monthKey),
    [entries, monthKey],
  )

  /**
   * In and out for a set of entries.
   *
   * Book-wide, transfers move money between two savings accounts, so they are
   * neither in nor out — they net to zero. Counting them on both sides (as this
   * once did) inflated each by the full transfer volume while the balance,
   * computed from the same rows, stayed correct.
   *
   * For one account a transfer is real movement, though: out of the source,
   * into the destination. So when the list is narrowed to an account, its
   * transfers count on the side they fall.
   */
  const flowsOf = useCallback((list: readonly SavingsEntry[], accountId: string) => {
    let inflow = 0
    let outflow = 0
    for (const e of list) {
      if (accountId) {
        if (e.account === accountId) {
          if (e.type === 'Income') inflow += e.amount
          else outflow += e.amount
        } else if (e.type === 'Transfer' && e.toAccount === accountId) {
          inflow += e.amount
        }
      } else if (e.type === 'Income') inflow += e.amount
      else if (e.type === 'Expense') outflow += e.amount
    }
    return { inflow, outflow }
  }, [])

  const monthFlows = useMemo(() => flowsOf(monthEntries, accountFilter), [flowsOf, monthEntries, accountFilter])
  /** The calendar month we are in, for the overview's "This month" tile. */
  const thisMonthFlows = useMemo(() => {
    const key = currentMonthKey()
    return flowsOf(entries.filter(e => monthKeyOf(e.date) === key), '')
  }, [flowsOf, entries])

  /**
   * Per-account in and out, lifetime. A transfer counts once on each side here,
   * which is right for a single account's movement.
   */
  const accountSummary = useMemo(
    () => accounts.map(({ id, name, kind, closedOn }) => {
      const { inflow, outflow } = flowsOf(entries, id)
      return { id, name, kind, closedOn, balance: balances[id] || 0, income: inflow, expense: outflow }
    }),
    [accounts, balances, entries, flowsOf],
  )

  /** Open accounts, narrowed by the kind chips. Closed ones get their own group. */
  const openAccounts = useMemo(
    () => accountSummary.filter(a => !a.closedOn && (!kindFilter || a.kind === kindFilter)),
    [accountSummary, kindFilter],
  )
  const closedAccounts = useMemo(
    () => accountSummary.filter(a => a.closedOn && (!kindFilter || a.kind === kindFilter)),
    [accountSummary, kindFilter],
  )

  /**
   * One overview tile per kind that has an open account, in catalog order.
   *
   * Open accounts only, so the tiles add up to "Total saved" above them. A
   * kind is shown even at ₹0: the account exists, and hiding its tile is what
   * left the old grid with gaps that moved around as balances changed.
   */
  const kindTiles = useMemo(() => {
    const open = accountSummary.filter(a => !a.closedOn)
    return ACCOUNT_KINDS
      .filter(k => open.some(a => a.kind === k.value))
      .map(k => ({
        kind: k.value,
        label: k.label,
        icon: k.icon,
        total: open.filter(a => a.kind === k.value).reduce((s, a) => s + a.balance, 0),
      }))
  }, [accountSummary])
  /* Unknown kinds fall back to Savings Bank in `accountKindMeta`; count them
     there too so no open account is left out of the tiles. */
  const unknownKindTotal = useMemo(
    () => accountSummary
      .filter(a => !a.closedOn && !ACCOUNT_KINDS.some(k => k.value === a.kind))
      .reduce((s, a) => s + a.balance, 0),
    [accountSummary],
  )

  const presentKinds = useMemo(
    () => kindsPresent(accountSummary.map(a => ({ accountKind: a.kind }))),
    [accountSummary],
  )

  /**
   * Accounts the form may write to.
   *
   * Open ones, plus the account the entry being edited already sits on — an old
   * row on a since-closed account must stay editable, and dropping it from the
   * list would silently move the entry somewhere else on the next save.
   */
  const formAccounts = useMemo(
    () => accounts.filter(a => !a.closedOn || a.id === editEntry?.account || a.id === editEntry?.toAccount),
    [accounts, editEntry],
  )

  /**
   * How far each recurring deposit has got, keyed by account id.
   *
   * Progress is counted from money actually deposited rather than from a
   * schedule, so a missed month shows as a missed month instead of the app
   * assuming the instalment happened. Contributions arrive as Income (a direct
   * deposit) or as a Transfer into the account.
   */
  const rdProgress = useMemo(() => {
    const out = new Map<string, { done: number; total: number; maturity: string | null; instalment: number }>()
    for (const a of accounts) {
      if (!a.rd) continue
      const rd = a.rd
      const paid = entries
        .filter(e => (e.type === 'Income' && e.account === a.id) || (e.type === 'Transfer' && e.toAccount === a.id))
        .reduce((sum, e) => sum + e.amount, 0)
      const maturity =
        rd.startDate && rd.months
          ? (() => {
              // Build in local time so the maturity day matches the start day
              // regardless of the viewer's UTC offset.
              const [sy, sm, sd] = (rd.startDate as string).split('-').map(Number)
              return localIsoDate(new Date(sy, sm - 1 + (rd.months as number), sd))
            })()
          : null
      out.set(a.id, { done: Math.floor(paid / rd.instalment), total: rd.months ?? 0, maturity, instalment: rd.instalment })
    }
    return out
  }, [accounts, entries])

  /** "RD · 11 of 60 paid · matures Jan 2030" — the card's second line. */
  function accountSubtitle(id: string, kindLabel: string): string {
    const rd = rdProgress.get(id)
    if (!rd) return kindLabel
    const progress = rd.total
      ? `${rd.done} of ${rd.total} paid${rd.maturity ? ` · matures ${monthYearLabel(rd.maturity)}` : ''}`
      : `${rd.done} paid · ${fmt(rd.instalment)} a month`
    return `${kindLabel} · ${progress}`
  }

  /**
   * Searching escapes the month.
   *
   * The list is scoped to the selected month so it stops growing without bound,
   * but a search that could only ever look inside one month would be close to
   * useless — you search precisely because you do not know when something was.
   * So a non-empty query spans the whole ledger, and the header says so.
   */
  const searchingAllMonths = search.trim().length > 0

  const filteredEntries = useMemo(() => {
    const scope = searchingAllMonths ? entries : monthEntries
    const q = search.trim().toLowerCase()
    return scope
      .filter(e => typeFilter === 'All' || e.type === typeFilter)
      .filter(e => !accountFilter || e.account === accountFilter || e.toAccount === accountFilter)
      .filter(e => {
        return !q
          || e.desc.toLowerCase().includes(q)
          || e.accountName.toLowerCase().includes(q)
          || (e.toAccountName?.toLowerCase().includes(q) ?? false)
          || e.type.toLowerCase().includes(q)
          || TYPE_NOUN[e.type].toLowerCase().includes(q)
          || (e.category?.toLowerCase().includes(q) ?? false)
      })
      // Newest date first, then most recently added within a day.
      .sort((a, b) => toDateInput(b.date).localeCompare(toDateInput(a.date)) || addedAt(b.id) - addedAt(a.id))
  }, [entries, monthEntries, searchingAllMonths, typeFilter, accountFilter, search])

  /** The sorted list cut into days, each with its own signed total. */
  const days = useMemo(() => {
    const out: { date: string; items: SavingsEntry[]; net: number }[] = []
    for (const e of filteredEntries) {
      const date = toDateInput(e.date)
      let day = out[out.length - 1]
      if (!day || day.date !== date) {
        day = { date, items: [], net: 0 }
        out.push(day)
      }
      day.items.push(e)
    }
    for (const day of out) {
      const { inflow, outflow } = flowsOf(day.items, accountFilter)
      day.net = inflow - outflow
    }
    return out
  }, [filteredEntries, flowsOf, accountFilter])

  const accountFilterName = accountFilter ? accountNameById(accounts, accountFilter) : ''

  /** The open entry came from a transaction: the register owns every field. */
  const editIsMirrored = Boolean(editEntry && isMirroredRow(editEntry.id))
  const formDirty =
    modalOpen && !editIsMirrored && (JSON.stringify(form) !== initialForm.current || (!editEntry && form.amount.trim() !== ''))

  function openForm(next: SavingsFormState, entry: SavingsEntry | null) {
    setEditEntry(entry)
    setFormError('')
    setDelConfirm(false)
    setForm(next)
    initialForm.current = JSON.stringify(next)
    setModalOpen(true)
  }

  function closeModal() {
    setFormError('')
    setModalOpen(false)
    setEditEntry(null)
    setForm(makeEmptyForm(accounts))
    setSaving(false)
    setDeleting(false)
    setDelConfirm(false)
  }

  function openAdd() {
    const next = makeEmptyForm(accounts)
    // Adding from an account's own list: that account is the obvious one.
    if (accountFilter && accounts.some(a => a.id === accountFilter && !a.closedOn)) {
      next.account = accountFilter
      if (next.toAccount === accountFilter) {
        next.toAccount = accounts.find(a => !a.closedOn && a.id !== accountFilter)?.id ?? next.toAccount
      }
    }
    openForm(next, null)
  }

  /** Same as add, but prefilled from an existing entry and dated today. */
  function openDuplicate(e: SavingsEntry) {
    openForm(duplicateOf(e, accounts), null)
  }

  function openEdit(e: SavingsEntry) {
    openForm({
      date: toDateInput(e.date),
      account: e.account,
      amount: String(e.amount),
      desc: e.desc,
      type: e.type,
      toAccount: e.toAccount ?? accounts.find(a => a.id !== e.account)?.id ?? accounts[0]?.id ?? '',
      category: e.category ?? 'Others',
    }, e)
  }

  /** Dashboard → this account's entries. */
  function showAccountEntries(id: string) {
    setAccountFilter(id)
    setActiveTab('transactions')
    if (typeof window !== 'undefined') window.scrollTo({ top: 0 })
  }

  function setField<K extends keyof SavingsFormState>(k: K, v: SavingsFormState[K]) {
    setFormError('')
    setForm(f => ({ ...f, [k]: v }))
  }

  /** Switching to Transfer needs a destination other than the source. */
  function setType(type: SavingsType) {
    setFormError('')
    setForm(f => {
      if (type !== 'Transfer' || (f.toAccount && f.toAccount !== f.account)) return { ...f, type }
      const to = formAccounts.find(a => a.id !== f.account)?.id ?? f.toAccount
      return { ...f, type, toAccount: to }
    })
  }

  function validate(): string {
    const amount = parseAmountInput(form.amount)
    if (!form.amount.trim()) return 'Enter an amount.'
    if (!Number.isFinite(amount) || amount <= 0) return 'Enter an amount greater than zero.'
    if (!form.account) return 'Pick an account.'
    if (form.type === 'Transfer') {
      if (!form.toAccount) return 'Pick the account the money goes to.'
      if (form.toAccount === form.account) return 'Pick a different account to transfer to.'
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date)) return 'Pick a date.'
    return ''
  }

  async function save() {
    if (saving || deleting) return
    const problem = validate()
    if (problem) {
      setFormError(problem)
      return
    }
    setSaving(true)
    setFormError('')
    const payload: Record<string, unknown> = {
      date: form.date,
      account: form.account,
      amount: parseAmountInput(form.amount),
      desc: form.desc.trim(),
      type: form.type === 'Income' ? 'INCOME' : form.type === 'Expense' ? 'EXPENSE' : 'TRANSFER',
    }
    if (form.type === 'Transfer') payload.toAccount = form.toAccount
    if (form.type === 'Expense') payload.category = form.category
    try {
      if (editEntry) await api.updateSavings({ ...payload, id: editEntry.id }, sheetName)
      else await api.addSavings(payload, sheetName)
      api.invalidateCache({ action: 'getEntries', params: { module: 'savings', ...(sheetName !== 'Savings' ? { sheetName } : {}) } })
      closeModal()
      await loadData()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  async function del() {
    if (!editEntry || deleting || saving) return
    if (!delConfirm) {
      setDelConfirm(true)
      return
    }
    setDeleting(true)
    setFormError('')
    const deletingId = editEntry.id
    try {
      await api.deleteSavings(deletingId, sheetName)
      setEntries(prev => prev.filter(entry => entry.id !== deletingId))
      api.invalidateCache({ action: 'getEntries', params: { module: 'savings', ...(sheetName !== 'Savings' ? { sheetName } : {}) } })
      closeModal()
      await loadData()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Delete failed')
    } finally {
      setDeleting(false)
    }
  }

  if (!accountsProp && (accountsLoading || accounts.length === 0)) {
    return (
      <div className="ui-kit-page-shell savings-page">
        <div className="pg savings-page">
          {accountsLoading ? (
            <LoadingState variant="section" />
          ) : (
            <p style={{ color: 'var(--muted)', padding: 16, fontSize: 14 }}>
              No savings accounts configured. Add accounts in Settings → Accounts with &quot;Used for&quot; including Savings.
            </p>
          )}
        </div>
      </div>
    )
  }

  /** In / Out on an account card: a zero is just a muted figure, no colour or arrow. */
  function flowProps(income: number, expense: number) {
    return {
      income: fmt(income),
      expense: fmt(expense),
      incomeTone: income ? ('green' as const) : ('muted' as const),
      expenseTone: expense ? ('red' as const) : ('muted' as const),
      incomeIcon: income ? <ArrowDownRight size={11} strokeWidth={2.4} /> : undefined,
      expenseIcon: expense ? <ArrowUpRight size={11} strokeWidth={2.4} /> : undefined,
    }
  }

  const thisMonthNet = thisMonthFlows.inflow - thisMonthFlows.outflow
  const overviewTiles = kindTiles.map(t => (t.kind === 'savings_bank' ? { ...t, total: t.total + unknownKindTotal } : t))
  // "Total saved" spans the row; the kind tiles pair up beneath it. An odd
  // count would leave one tile alone on the last row, so the month's flow
  // fills the gap.
  const showThisMonthTile = overviewTiles.length % 2 === 1

  function entryRow(e: SavingsEntry) {
    const mirrored = isMirroredRow(e.id)
    const isTransfer = e.type === 'Transfer'
    const route = isTransfer && e.toAccountName ? `${e.accountName} → ${e.toAccountName}` : e.accountName
    // A blank description falls back to the category (withdrawals) or the type,
    // and the sub-line then skips the category rather than saying it twice.
    const title = e.desc.trim() || (e.type === 'Expense' && e.category ? e.category : TYPE_NOUN[e.type])
    const meta = [
      e.type === 'Expense' && e.desc.trim() ? e.category || 'Others' : '',
      route,
      mirrored ? MIRRORED_ROW_BADGE : '',
    ]
      .filter(Boolean)
      .join(' · ')
    const icon =
      e.type === 'Income'
        ? <ArrowDownRight size={14} />
        : isTransfer
          ? <Repeat2 size={14} />
          : <CatIcon cat={e.category || 'Others'} size={14} />
    return (
      <TransactionCard
        key={e.id}
        variant="row"
        title={title}
        meta={meta}
        amount={`${e.type === 'Income' ? '+' : e.type === 'Expense' ? '−' : ''}${fmt(e.amount)}`}
        tone={e.type === 'Income' ? 'green' : e.type === 'Expense' ? 'red' : 'navy'}
        icon={icon}
        onClick={() => openEdit(e)}
        onDuplicate={() => openDuplicate(e)}
      />
    )
  }

  return (
    <div className="ui-kit-page-shell savings-page">
      <nav className="bottom-nav">
        <button
          type="button"
          className={`bottom-nav-item${activeTab === 'dashboard' ? ' active' : ''}`}
          onClick={() => setActiveTab('dashboard')}
        >
          <span className="bottom-nav-icon"><LayoutDashboard size={19} /></span>
          <span>Dashboard</span>
        </button>
        <button
          type="button"
          className={`bottom-nav-item${activeTab === 'transactions' ? ' active' : ''}`}
          onClick={() => setActiveTab('transactions')}
        >
          <span className="bottom-nav-icon"><List size={19} /></span>
          <span>Transactions</span>
        </button>
      </nav>

      <div className="pg savings-page">
        {activeTab === 'dashboard' && (
          <>
            <SectionBlock title={`${title} Metrics`} icon={<BarChart3 size={14} />} right={loading ? <LoadingState variant="inline" /> : null}>
              <div className="savings-page-metrics">
                {/* One 2-column grid with no orphan: Total saved spans the top
                    row, kinds pair up beneath, and "This month" fills an odd
                    slot. Kind tiles filter the account list below. */}
                <KpiGrid variant="compact" className="savings-overview-grid">
                  <KpiCard full label="Total saved" value={signedFmt(availableBalance)} tone="navy" icon={<Wallet size={14} />} />
                  {overviewTiles.map(t => (
                    <KpiCard
                      key={t.kind}
                      label={t.label}
                      value={signedFmt(t.total)}
                      tone={t.total < 0 ? 'red' : 'muted'}
                      icon={<t.icon size={14} />}
                      className={kindFilter === t.kind ? 'savings-kind-tile--active' : ''}
                      onClick={() => setKindFilter(f => (f === t.kind ? '' : t.kind))}
                    />
                  ))}
                  {showThisMonthTile && (
                    <KpiCard
                      label="This month"
                      value={`${thisMonthNet > 0 ? '+' : thisMonthNet < 0 ? '−' : ''}${fmt(Math.abs(thisMonthNet))}`}
                      subtitle={`in ${fmt(thisMonthFlows.inflow)} · out ${fmt(thisMonthFlows.outflow)}`}
                      tone={thisMonthNet > 0 ? 'green' : thisMonthNet < 0 ? 'red' : 'muted'}
                      icon={<CalendarDays size={14} />}
                    />
                  )}
                </KpiGrid>
              </div>
            </SectionBlock>

            <SectionBlock title="Accounts" icon={<Wallet size={14} />}>
              <div className="ui-stack">
                <AccountKindPills kinds={presentKinds} active={kindFilter} onChange={setKindFilter} />
                {openAccounts.map(({ id, name, kind, balance, income, expense }) => {
                  const meta = accountKindMeta(kind)
                  return (
                    <BalanceRow
                      key={id}
                      title={name}
                      subtitle={accountSubtitle(id, meta.label)}
                      icon={<meta.icon size={14} aria-hidden />}
                      iconTone={balance < 0 ? 'red' : 'navy'}
                      value={signedFmt(balance)}
                      valueTone={balance < 0 ? 'red' : undefined}
                      {...flowProps(income, expense)}
                      onClick={() => showAccountEntries(id)}
                      ariaLabel={`${name}, ${signedFmt(balance)}. Show entries`}
                    />
                  )
                })}
                {openAccounts.length === 0 && (
                  <p style={{ color: 'var(--muted)', fontSize: 14, margin: 0 }}>No open accounts of this type.</p>
                )}
              </div>
            </SectionBlock>

            {/* Closed accounts keep their history and whatever is left in them.
                They sit apart from Total saved rather than being hidden, so the
                two groups still add up to the ledger total. */}
            {closedAccounts.length > 0 && (
              <>
                <Spacer size={6} />
                <SectionBlock title="Closed" icon={<Wallet size={14} />} right={<SectionChip>{closedAccounts.length}</SectionChip>}>
                  <div className="ui-stack">
                    {closedAccounts.map(({ id, name, kind, closedOn, balance }) => {
                      const meta = accountKindMeta(kind)
                      return (
                        <BalanceRow
                          key={id}
                          title={name}
                          subtitle={`${meta.label} · closed ${monthYearLabel(closedOn as string)}`}
                          icon={<meta.icon size={14} aria-hidden />}
                          iconTone="muted"
                          value={signedFmt(balance)}
                          valueTone="muted"
                          onClick={() => showAccountEntries(id)}
                          ariaLabel={`${name}, closed, ${signedFmt(balance)}. Show entries`}
                        />
                      )
                    })}
                  </div>
                </SectionBlock>
              </>
            )}

            <Spacer size={6} />
          </>
        )}

        {activeTab === 'transactions' && (
          <>
            {/* Two fixed rows: the stepper with the month centred between
                edge-pinned arrows, then the month's in and out in a divided
                half-and-half row beneath it. The figures are context for the
                list, not headline metrics, so they read at label size. With an
                account chip on, they are that account's in and out. */}
            <div className="savings-month-bar">
              <div className="savings-month-stepper">
                <button type="button" className="nav-arrow" onClick={() => setMonthKey(k => shiftMonthKey(k, -1))} aria-label="Previous month">
                  <ChevronLeft size={16} />
                </button>
                <span className="savings-month-bar-label">{monthKeyLabel(monthKey)}</span>
                <button type="button" className="nav-arrow" onClick={() => setMonthKey(k => shiftMonthKey(k, 1))} aria-label="Next month">
                  <ChevronRight size={16} />
                </button>
              </div>
              <div className="savings-month-flows">
                <div className={`savings-month-flow ${monthFlows.inflow ? 'ui-tone-green' : 'ui-tone-muted'}`}>
                  <div className="savings-month-flow-head">
                    <span className="savings-month-flow-label">In</span>
                    {monthFlows.inflow ? (
                      <span className="savings-month-flow-icon">
                        <ArrowDownRight size={11} strokeWidth={2.4} aria-hidden />
                      </span>
                    ) : null}
                  </div>
                  <span className="savings-month-flow-value">{fmt(monthFlows.inflow)}</span>
                </div>
                <div className={`savings-month-flow ${monthFlows.outflow ? 'ui-tone-red' : 'ui-tone-muted'}`}>
                  <div className="savings-month-flow-head">
                    <span className="savings-month-flow-label">Out</span>
                    {monthFlows.outflow ? (
                      <span className="savings-month-flow-icon">
                        <ArrowUpRight size={11} strokeWidth={2.4} aria-hidden />
                      </span>
                    ) : null}
                  </div>
                  <span className="savings-month-flow-value">{fmt(monthFlows.outflow)}</span>
                </div>
              </div>
            </div>
            <Spacer size={8} />
            <SectionBlock
              title="Entries"
              icon={<LayoutDashboard size={14} />}
              subtitle={searchingAllMonths ? 'Searching every month' : undefined}
              right={<SectionChip>{filteredEntries.length}</SectionChip>}
            >
              <div className="ui-stack">
                <SearchField
                  value={search}
                  placeholder="Search description, account, type…"
                  onChange={setSearch}
                  onClear={() => setSearch('')}
                  prefix={<Search size={15} />}
                />
                <div className="ui-kit-filter-row">
                  {accountFilter && (
                    <button
                      type="button"
                      className="ui-kit-filter-pill ui-kit-filter-pill--active savings-account-chip"
                      onClick={() => setAccountFilter('')}
                      aria-label={`Showing ${accountFilterName} only. Show all accounts`}
                    >
                      {accountFilterName} ×
                    </button>
                  )}
                  {(['All', ...SAVINGS_TYPES] as const).map(item => (
                    <button
                      key={item}
                      type="button"
                      className={`ui-kit-filter-pill${typeFilter === item ? ' active' : ''}`}
                      aria-pressed={typeFilter === item}
                      onClick={() => setTypeFilter(item)}
                    >
                      {item === 'All' ? 'All' : TYPE_CHIP_LABEL[item]}
                    </button>
                  ))}
                </div>
              </div>
            </SectionBlock>

            {loading ? (
              <LoadingState variant="section" />
            ) : days.length === 0 ? (
              <div className="txn-empty" data-testid="savings-empty">
                <div>
                  {searchingAllMonths
                    ? 'No entries match that search.'
                    : `No entries${accountFilter ? ` for ${accountFilterName}` : ''} in ${monthKeyLabel(monthKey)}.`}
                </div>
                {(accountFilter || typeFilter !== 'All') && (
                  <button
                    type="button"
                    className="btn btn-sm btn-cancel"
                    onClick={() => { setAccountFilter(''); setTypeFilter('All') }}
                  >
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              <div className="ui-stack savings-days">
                {days.map(day => (
                  <div key={day.date} data-day={day.date}>
                    <div className="ui-kit-txn-daybar">
                      <span>{dayLabel(day.date)}</span>
                      <strong>
                        {day.net < 0 ? '−' : day.net > 0 ? '+' : ''}
                        {fmt(Math.abs(day.net))}
                      </strong>
                    </div>
                    <ListStack>{day.items.map(entryRow)}</ListStack>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {error && (
          <p style={{ color: THEME_COLORS[5], fontSize: 13, padding: '12px 10px', marginTop: 12 }}>
            {'⚠ '}{error}
          </p>
        )}
      </div>

      <div className="fab-stack">
        <button
          type="button"
          className="fab"
          onClick={openAdd}
          aria-label={addButtonTitle ?? `Add ${title.toLowerCase()} entry`}
          title={addButtonTitle ?? `Add ${title.toLowerCase()} entry`}
        >
          <Plus size={24} />
        </button>
      </div>

      {modalOpen && (
        <ModalShell
          title={editEntry ? `Edit ${title.toLowerCase()} entry` : `Add ${title.toLowerCase()} entry`}
          onClose={closeModal}
          dirty={formDirty}
          error={formError}
          footer={
            <ModalActions
              primaryLabel={saving ? 'Saving…' : editEntry ? 'Save' : 'Add'}
              onPrimary={() => void save()}
              secondaryLabel={editIsMirrored ? 'Close' : 'Cancel'}
              onSecondary={closeModal}
              disabled={saving || deleting}
              // Nothing to save on a mirrored row: the transaction owns every
              // field. Delete stays live — it unlinks the pair and keeps the
              // transaction.
              hidePrimary={editIsMirrored}
              leading={editEntry ? (
                <button
                  type="button"
                  className="ui-kit-btn ui-kit-btn--solid btn-red"
                  onClick={() => void del()}
                  disabled={saving || deleting}
                >
                  {deleting ? 'Deleting…' : delConfirm ? 'Confirm delete?' : 'Delete'}
                </button>
              ) : null}
            />
          }
        >
          <form className="ui-stack" onSubmit={e => { e.preventDefault(); void save() }} noValidate>
            {editIsMirrored && (
              <p className="ui-kit-callout ui-tone-amber" role="note">
                {MIRRORED_ROW_NOTE}
              </p>
            )}
            <FormField label="Amount">
              <input
                ref={amountRef}
                className="form-inp"
                disabled={editIsMirrored}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                enterKeyHint="next"
                placeholder={zeroPlaceholder}
                value={form.amount}
                onChange={e => setField('amount', e.target.value)}
              />
            </FormField>
            <div className="ui-kit-field">
              <span className="form-lbl" id="savings-type-label">Type</span>
              <div className="ui-kit-seg" role="radiogroup" aria-labelledby="savings-type-label">
                {SAVINGS_TYPES.map(t => (
                  <button
                    key={t}
                    type="button"
                    role="radio"
                    aria-checked={form.type === t}
                    className={`ui-kit-seg-btn${form.type === t ? ' active' : ''}`}
                    data-type={t}
                    disabled={editIsMirrored}
                    onClick={() => setType(t)}
                  >
                    {TYPE_LABEL[t]}
                  </button>
                ))}
              </div>
            </div>
            <FormField label={form.type === 'Transfer' ? 'From account' : 'Account'}>
              <select className="form-sel" disabled={editIsMirrored} value={form.account} onChange={e => {
                const newAccount = e.target.value
                setField('account', newAccount)
                if (form.toAccount === newAccount) {
                  const newToAcct = formAccounts.find(a => a.id !== newAccount)
                  if (newToAcct) setField('toAccount', newToAcct.id)
                }
              }}>
                {formAccounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </FormField>
            {form.type === 'Transfer' && (
              <FormField label="To account">
                <select className="form-sel" disabled={editIsMirrored} value={form.toAccount} onChange={e => setField('toAccount', e.target.value)}>
                  {formAccounts.filter(a => a.id !== form.account).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </FormField>
            )}
            {form.type === 'Expense' && (
              <div className="ui-kit-field">
                <span className="form-lbl">Category</span>
                <OptionCombobox value={form.category} options={savingsExpenseCategories} onChange={(v: string) => setField('category', v)} />
              </div>
            )}
            <FormField label="Description">
              <input className="form-inp" disabled={editIsMirrored} type="text" placeholder="Optional" value={form.desc} onChange={e => setField('desc', e.target.value)} />
            </FormField>
            <FormField label="Date">
              <input className="form-inp" disabled={editIsMirrored} type="date" value={form.date} onChange={e => setField('date', e.target.value)} />
            </FormField>
          </form>
        </ModalShell>
      )}
    </div>
  )
}
