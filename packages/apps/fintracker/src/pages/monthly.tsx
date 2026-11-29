import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { ChevronLeft, ChevronRight, Plus, X as XIcon, Zap } from 'lucide-react'
import { useRouter } from 'next/router'
import { useStore } from '../store'
import { api, ApiError } from '../api'
import type { Transaction } from '../types'
import { SheetBackdrop, BottomNav, TransactionModal } from '../ui'
import Dashboard from './dashboard'
import Transactions from './transactions'
import Budget from './budget'
import { MNS } from '../config'
import { BudgetMonthRangeFields } from '../components/BudgetMonthRangeFields'
import { QuickAddBar } from '../components/QuickAddBar'
import { currentMonthYear, expenseCategoriesWithBudget, incomeCategoriesWithBudget, isoDate, monthYearApiKey } from '../utils'
import { useFintrackerModes } from '../context/FintrackerModesContext'
import { budgetAppliesToLabelMonth, cycleMonthYearForDate, cycleSubtitle } from '../expenseCycle'
import { useMoneyFormatting } from '../hooks/useFormatMoney'
import { LENDING_NEW_REF_OPTIONS, useTransactionRefOptions } from '../hooks/useTransactionRefOptions'
import { useKeyboardInset } from '../hooks/useKeyboardInset'
import { readSnapshot, writeSnapshot } from '../lib/snapshotCache'
import { newClientId, parseAmountShorthand } from '@fintracker-vault/utils'
import { frequentCombos, lastCategory, readModeMemory, rememberMode, suggestModeFor } from '../lib/quickSuggest'
import type { DueItem } from '../lib/reminders'

type TabId = 'dash' | 'txns' | 'bud'

/**
 * A quick-add entry whose save failed. Kept with the exact payload (and so
 * the exact id) that was sent, so Retry is the same row on the server: if the
 * first attempt did land after all, the retry is a no-op rather than a copy.
 */
type FailedDraft = {
  id: string
  payload: Record<string, unknown>
  row: Transaction
  error: string
  at: number
}

/**
 * Device copy of failed drafts, so closing the app does not lose them. Goes
 * through the snapshot store: scoped to the org, and cleared on sign-out like
 * every other device copy of this account's figures.
 */
const FAILED_DRAFTS_SNAP = 'quickadd:failed'

const TAB_Q: Record<TabId, string> = { dash: 'dash', txns: 'txns', bud: 'bud' }

/**
 * A copy of `row` for the add form: no id, dated today.
 *
 * `Transaction.date` is `DD-MMM-YY`, not ISO — writing ISO here made the modal's
 * parser fail and silently fall back to today, which looked right by accident.
 */
/** `DD-MMM-YY` for today, local time. */
function todayGas(): string {
  const d = new Date()
  return `${String(d.getDate()).padStart(2, '0')}-${MNS[d.getMonth()]}-${String(d.getFullYear()).slice(2)}`
}

/** The cycle before `month year`. */
function prevCycle(month: string, year: string): { month: string; year: string } {
  const i = MNS.indexOf(month as typeof MNS[number])
  return i <= 0 ? { month: MNS[11], year: String(parseInt(year, 10) - 1) } : { month: MNS[i - 1], year }
}

/** How long a toast with an Undo stays up. */
const UNDO_TOAST_MS = 6000

type Snack = {
  msg: string
  variant: 'success' | 'error' | 'info'
  /** One action, e.g. Undo. */
  action?: { label: string; run: () => void }
  /** A second, quieter line (the budget left after a save). */
  sub?: string
  /** Distinguishes two toasts with the same text, so the timer restarts. */
  key: number
}

function duplicateOf(row: Transaction): Transaction {
  const d = new Date()
  const today = `${String(d.getDate()).padStart(2, '0')}-${MNS[d.getMonth()]}-${String(d.getFullYear()).slice(2)}`
  return { ...row, id: '', date: today }
}

export default function Monthly() {
  const router = useRouter()
  const { state, dispatch } = useStore()
  const money = useMoneyFormatting()
  const { paymentModeOptions, transferTargetOptions } = useFintrackerModes()
  const [tab, setTab] = useState<TabId>('dash')
  const [modalOpen, setModalOpen] = useState(false)
  // Eight requests (loans, lending books, policies…) that only the full form
  // uses. They used to fire on every visit to Monthly, competing with the
  // month itself; now they load the first time the form opens.
  const refOptions = useTransactionRefOptions(modalOpen)
  /** The floating one-line entry. Opened by the plus button on every tab but Budget. */
  const [quickOpen, setQuickOpen] = useState(false)
  /** Line handed in by a link (`?quick=1&q=4200 LIC Insurance HDFC`). Shown, never auto-saved. */
  const [quickPrefill, setQuickPrefill] = useState('')
  const keyboardInset = useKeyboardInset(quickOpen)
  /** Forces TransactionModal to remount; duplicated rows all share id ''. */
  const [modalNonce, setModalNonce] = useState(0)
  /**
   * Id the open form uses if it adds a row. One per opening, so tapping Add
   * again after a timeout re-sends the same row instead of making a second.
   */
  const [modalNewId, setModalNewId] = useState('')
  /** The failed quick-add entry being fixed in the form, if any. */
  const [modalDraftId, setModalDraftId] = useState<string | null>(null)
  const [failedDrafts, setFailedDrafts] = useState<FailedDraft[]>([])
  const draftsLoaded = useRef(false)
  const [editRow, setEditRow] = useState<typeof state.rows[0] | null>(null)
  const [snackbar, setSnackbar] = useState<Snack | null>(null)
  /** The quick-add card, so a toast can sit above it. */
  const quickPopRef = useRef<HTMLDivElement>(null)
  /** Month picker sheet, opened by tapping the month name on the current cycle. */
  const [monthPickOpen, setMonthPickOpen] = useState(false)
  const snackbarTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [budgetAddOpen, setBudgetAddOpen] = useState(false)
  const [budgetName, setBudgetName] = useState('')
  const [budgetVal, setBudgetVal] = useState('')
  const [budgetSaving, setBudgetSaving] = useState(false)
  const [budgetStartMonth, setBudgetStartMonth] = useState<string | null>(null)
  const [budgetEndMonth, setBudgetEndMonth] = useState<string | null>(null)

  const closeBudgetAdd = useCallback(() => {
    setBudgetAddOpen(false)
    setBudgetName('')
    setBudgetVal('')
    setBudgetStartMonth(null)
    setBudgetEndMonth(null)
  }, [])

  // Home-screen shortcut "Add expense" lands on /monthly?quick=1: open the
  // quick-add box straight away, then drop the flag so a reload does not.
  useEffect(() => {
    if (!router.isReady || router.query.quick !== '1') return
    const q = typeof router.query.q === 'string' ? router.query.q.slice(0, 200) : ''
    setQuickPrefill(q)
    setQuickOpen(true)
    const { quick: _quick, q: _q, ...rest } = router.query
    void _quick
    void _q
    void router.replace({ pathname: '/monthly', query: { tab: 'dash', ...rest } }, undefined, { shallow: true })
  }, [router])

  const goTab = useCallback(
    (id: TabId) => {
      setTab(id)
      void router.replace({ pathname: '/monthly', query: { tab: TAB_Q[id] } }, undefined, { shallow: true })
    },
    [router],
  )

  useEffect(() => {
    if (!router.isReady || router.pathname !== '/monthly') return
    const q = router.query.tab
    const raw = typeof q === 'string' ? q : Array.isArray(q) ? q[0] : undefined
    // `cc` and `acct` were the Credits and Accounts tabs; both now live in the
    // dashboard's Sources section, so old links land there rather than 404.
    const fromQuery: Record<string, TabId> = { dash: 'dash', txns: 'txns', bud: 'bud', cc: 'dash', acct: 'dash' }
    if (raw && fromQuery[raw]) {
      setTab(fromQuery[raw])
      return
    }
    setTab('dash')
    if (raw === undefined) {
      void router.replace({ pathname: '/monthly', query: { tab: 'dash' } }, undefined, { shallow: true })
    }
  }, [router.isReady, router.pathname, router.query.tab, router])

  /** The cycle on screen, for discarding responses that arrive after the user moved on. */
  const viewRef = useRef({ month: state.month, year: state.year })
  viewRef.current = { month: state.month, year: state.year }
  /** Latest loadMonth call; an older response that lands later is ignored. */
  const loadSeq = useRef(0)
  /** Quick-add saves in flight; the reconciling reload waits for the last one. */
  const savingCount = useRef(0)

  /**
   * One toast at a time: a new one replaces whatever is showing, Undo and all.
   * A toast with an action stays up longer, long enough to reach the button.
   */
  const showStatus = useCallback((msg: string, action?: Snack['action'], sub?: string) => {
    if (snackbarTimerRef.current) clearTimeout(snackbarTimerRef.current)
    const variant: 'success' | 'error' | 'info' = msg.includes('✓')
      ? 'success'
      : msg.includes('⚠')
        ? 'error'
        : 'info'
    setSnackbar(cur => ({ msg, variant, action, sub, key: (cur?.key ?? 0) + 1 }))
    snackbarTimerRef.current = setTimeout(() => {
      setSnackbar(null)
      snackbarTimerRef.current = null
    }, action ? UNDO_TOAST_MS : 3200)
  }, [])
  const showPlainStatus = useCallback((msg: string) => showStatus(msg), [showStatus])
  const dismissStatus = useCallback(() => {
    if (snackbarTimerRef.current) clearTimeout(snackbarTimerRef.current)
    snackbarTimerRef.current = null
    setSnackbar(null)
  }, [])

  useEffect(() => {
    return () => {
      if (snackbarTimerRef.current) clearTimeout(snackbarTimerRef.current)
    }
  }, [])

  /**
   * Load a cycle's rows.
   *
   * The last copy on this device paints first, so opening the app shows the
   * month at once instead of a spinner for a full round trip. `quiet` is for
   * refreshes after a save: the list already holds the new row, and flipping
   * the whole dashboard to a spinner after every entry was the slowest part
   * of adding a spend.
   */
  const loadMonth = useCallback(async (month: string, year: string, opts: { quiet?: boolean } = {}) => {
    const seq = ++loadSeq.current
    const snapKey = `rows:${month}-${year}`
    const snap = opts.quiet ? null : readSnapshot<Transaction[]>(snapKey)
    if (snap) {
      dispatch({ type: 'SET_ROWS', payload: snap })
      dispatch({ type: 'SET_LOADING', payload: false })
    } else if (!opts.quiet) {
      dispatch({ type: 'SET_LOADING', payload: true })
    }
    try {
      const rows = await api.getData(month, year)
      // Ignore a response for a month that is no longer on screen, or one
      // overtaken by a newer load.
      if (viewRef.current.month !== month || viewRef.current.year !== year) return
      if (seq !== loadSeq.current) return
      dispatch({ type: 'SET_ROWS', payload: rows })
      writeSnapshot(snapKey, rows)
    } catch (e) {
      showStatus('⚠ ' + (e instanceof Error ? e.message : 'Load failed'))
    } finally {
      if (!opts.quiet && viewRef.current.month === month && viewRef.current.year === year) {
        dispatch({ type: 'SET_LOADING', payload: false })
      }
    }
  }, [dispatch, showStatus])

  useEffect(() => {
    void loadMonth(state.month, state.year).catch(() => {
      showStatus('⚠ Failed to connect to backend')
      dispatch({ type: 'SET_LOADING', payload: false })
    })
  }, [state.month, state.year, loadMonth, dispatch, showStatus])

  const expenseCategoryOptions = useMemo(
    () => expenseCategoriesWithBudget(state.budget),
    [state.budget],
  )
  const incomeCategoryOptions = useMemo(
    () => incomeCategoriesWithBudget(state.budget),
    [state.budget],
  )

  const changeMonth = useCallback(async (dir: 1 | -1) => {
    const idx = MNS.indexOf(state.month as typeof MNS[number])
    let newIdx = idx + dir
    let newYear = parseInt(state.year)
    if (newIdx < 0) { newIdx = 11; newYear-- }
    if (newIdx > 11) { newIdx = 0; newYear++ }
    const newMonth = MNS[newIdx]
    dispatch({ type: 'SET_MONTH', payload: { month: newMonth, year: String(newYear) } })
  }, [state.month, state.year, dispatch])

  /**
   * "✓ Saved", or "✓ Saved to Oct 2026 (19 Sep – 18 Oct)" when the date files
   * the row under a different cycle than the one on screen. Without this the
   * row simply never appears in the open list and looks lost.
   */
  const savedStatus = useCallback(
    (dateUi?: string, what = '') => {
      const head = what ? `✓ Saved ${what}` : '✓ Saved'
      if (!dateUi) return head
      try {
        const { month, year } = cycleMonthYearForDate(isoDate(dateUi), state.fintracker)
        if (month === state.month && year === state.year) return head
        return `${head} to ${month} ${year} (${cycleSubtitle(month, year, state.fintracker)})`
      } catch {
        return head
      }
    },
    [state.fintracker, state.month, state.year],
  )

  /** The cycle's budget lines that apply, by name (the dashboard reads them the same way). */
  const budgetCaps = useMemo(() => {
    let key = ''
    try {
      key = monthYearApiKey(state.month, state.year)
    } catch {
      /* keep every line */
    }
    const caps = new Map<string, number>()
    for (const b of state.budget) {
      if (!b.name.trim() || !(b.amount > 0)) continue
      if (key && !budgetAppliesToLabelMonth(b, key)) continue
      caps.set(b.name, b.amount)
    }
    return caps
  }, [state.budget, state.month, state.year])

  /**
   * "Groceries: ₹800 left of ₹5,000" (or "over by ₹X") after a save into the
   * cycle on screen, when that category has a budget. `rows` must already
   * include the saved row.
   */
  const budgetNote = useCallback(
    (category: string, rows: readonly Transaction[]): string => {
      const cap = budgetCaps.get(category)
      if (!cap) return ''
      const spent = rows.filter(r => r.t === 'Expense' && r.c === category).reduce((t, r) => t + r.a, 0)
      const left = cap - spent
      return left >= 0
        ? `${category}: ${money.format(left)} left of ${money.format(cap)}`
        : `${category}: over by ${money.format(-left)} of ${money.format(cap)}`
    },
    [budgetCaps, money],
  )

  /** Rows the latest state holds, for callbacks that run after an await. */
  const rowsRef = useRef(state.rows)
  rowsRef.current = state.rows

  /** Frequent entries for the quick-add chips: this cycle plus the last one's device copy. */
  const combos = useMemo(() => {
    const p = prevCycle(state.month, state.year)
    const prev = readSnapshot<Transaction[]>(`rows:${p.month}-${p.year}`) ?? []
    return frequentCombos([...state.rows, ...(Array.isArray(prev) ? prev : [])])
  }, [state.rows, state.month, state.year])

  /** The account to default to for a category (last used with it, else last used, else first). */
  const suggestMode = useCallback(
    (category: string) => suggestModeFor(category, rowsRef.current, paymentModeOptions, readModeMemory()),
    [paymentModeOptions],
  )

  const budgetMonthOptions = useMemo(() => {
    const now = new Date(parseInt(state.year, 10), MNS.indexOf(state.month as typeof MNS[number]))
    const opts: Array<{ label: string; value: string }> = []
    for (let i = -24; i <= 12; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() + i, 1)
      const y = d.getFullYear()
      const m = String(d.getMonth() + 1).padStart(2, '0')
      const mIdx = d.getMonth()
      opts.push({ label: `${MNS[mIdx]} ${y}`, value: `${y}-${m}` })
    }
    return opts
  }, [state.month, state.year])

  const addBudget = useCallback(async () => {
    const val = parseFloat(budgetVal)
    const name = budgetName.trim()
    if (!name || isNaN(val) || val < 0) {
      showStatus('⚠ Enter name and a valid amount')
      return
    }
    setBudgetSaving(true)
    try {
      await api.addBudgetEntry(name, val, budgetStartMonth, budgetEndMonth)
      api.invalidateCache({ action: 'getBudget' })
      api.invalidateCache({ action: 'init' })
      const init = await api.init(state.month, state.year)
      dispatch({ type: 'SET_BUDGET', payload: init.budget })
      showStatus('✓ Budget saved')
      closeBudgetAdd()
    } catch (e) {
      showStatus('⚠ ' + (e instanceof Error ? e.message : 'Save failed'))
    } finally {
      setBudgetSaving(false)
    }
  }, [budgetEndMonth, budgetName, budgetStartMonth, budgetVal, closeBudgetAdd, dispatch, showStatus, state.month, state.year])

  /** Open the full form: `row` with an id edits it, otherwise it is a new row. */
  const openForm = useCallback((row: Transaction | null, opts: { draftId?: string } = {}) => {
    setEditRow(row)
    setModalDraftId(opts.draftId ?? null)
    setModalNewId(opts.draftId ?? newClientId())
    setModalOpen(true)
    setModalNonce(n => n + 1)
  }, [])

  /**
   * "Coming up" row → the form, filled in: the amount, the name as the
   * description, Expense, and the subscription / policy as the link. The
   * category and account come from the last payment linked to the same thing,
   * when there is one.
   */
  const openReminder = useCallback(
    (item: DueItem) => {
      const prior = item.id
        ? state.rows.find(r => r.refKind === item.kind && r.refId === item.id)
        : undefined
      const cats = expenseCategoryOptions
      const category =
        prior?.c && cats.includes(prior.c)
          ? prior.c
          : item.kind === 'insurance' && cats.includes('Insurance')
            ? 'Insurance'
            : ''
      const pm = item.paymentMethod.trim().toLowerCase()
      const named = paymentModeOptions.find(m => m.trim().toLowerCase() === pm)
      const mode = prior?.m && paymentModeOptions.includes(prior.m) ? prior.m : named ?? suggestMode(category)
      openForm({
        id: '',
        date: todayGas(),
        desc: item.name,
        a: item.amount,
        c: category,
        t: 'Expense',
        m: mode,
        notes: '',
        ...(item.id ? { refKind: item.kind, refId: item.id } : {}),
      })
    },
    [expenseCategoryOptions, openForm, paymentModeOptions, state.rows, suggestMode],
  )

  // ---- Month header: jump to the current cycle, or pick one --------------
  const current = useMemo(() => currentMonthYear(state.fintracker), [state.fintracker])
  const onCurrent = current.month === state.month && current.year === state.year
  const pickableMonths = useMemo(() => {
    const out: Array<{ month: string; year: string }> = []
    let c: { month: string; year: string } = { month: current.month, year: current.year }
    for (let i = 0; i < 24; i++) {
      out.push(c)
      c = prevCycle(c.month, c.year)
    }
    return out
  }, [current.month, current.year])
  const goMonth = useCallback(
    (m: { month: string; year: string }) => {
      setMonthPickOpen(false)
      if (m.month === state.month && m.year === state.year) return
      dispatch({ type: 'SET_MONTH', payload: m })
    },
    [dispatch, state.month, state.year],
  )

  // Failed drafts survive a reload or a closed app: read once, then mirror
  // every change back to the device.
  useEffect(() => {
    const saved = readSnapshot<FailedDraft[]>(FAILED_DRAFTS_SNAP)
    if (Array.isArray(saved) && saved.length) {
      setFailedDrafts(cur => {
        const have = new Set(cur.map(d => d.id))
        return [...cur, ...saved.filter(d => d && typeof d.id === 'string' && !have.has(d.id))]
      })
    }
    draftsLoaded.current = true
  }, [])
  useEffect(() => {
    if (draftsLoaded.current) writeSnapshot(FAILED_DRAFTS_SNAP, failedDrafts)
  }, [failedDrafts])

  const keepDraft = useCallback((d: FailedDraft) => {
    setFailedDrafts(cur => [...cur.filter(x => x.id !== d.id), d])
  }, [])
  const dropDraft = useCallback((id: string) => {
    setFailedDrafts(cur => (cur.some(x => x.id === id) ? cur.filter(x => x.id !== id) : cur))
  }, [])

  /** Undo an add: delete that row (by its id) and refresh. */
  const undoAdd = useCallback(
    async (row: Transaction) => {
      dismissStatus()
      dispatch({ type: 'REMOVE_ROW', payload: row.id })
      try {
        await api.deleteRow(state.month, state.year, row.id)
        showStatus(`Removed ${money.format(row.a)} ${row.desc || row.c}`)
      } catch (e) {
        showStatus('⚠ Undo failed — ' + (e instanceof Error ? e.message : 'try again'))
      }
      void loadMonth(state.month, state.year, { quiet: true })
    },
    [dismissStatus, dispatch, loadMonth, money, showStatus, state.month, state.year],
  )

  /**
   * Undo a delete: put the row back with the same fields — and the same id,
   * so a link or a mirror keyed on it comes back as it was. If the id cannot
   * be reused (the server refuses it), it comes back under a new one.
   */
  const undoDelete = useCallback(
    async (row: Transaction) => {
      dismissStatus()
      const payload: Record<string, unknown> = {
        month: state.month,
        year: state.year,
        date: row.date,
        desc: row.desc,
        a: row.a,
        c: row.t === 'Transfer' ? row.c || 'Transfer' : row.c,
        t: row.t,
        m: row.m,
        notes: row.notes ?? '',
        ...(row.t === 'Transfer' && row.transferTo ? { transferTo: row.transferTo } : {}),
        refKind: row.refKind ?? '',
        refId: row.refId ?? '',
      }
      try {
        try {
          await api.addRow({ ...payload, id: row.id })
        } catch (e) {
          if (!(e instanceof ApiError) || e.status !== 409) throw e
          await api.addRow(payload)
        }
        showStatus(`✓ Restored ${money.format(row.a)} ${row.desc || row.c}`)
      } catch (e) {
        showStatus('⚠ Undo failed — ' + (e instanceof Error ? e.message : 'try again'))
      }
      void loadMonth(state.month, state.year, { quiet: true })
    },
    [dismissStatus, loadMonth, money, showStatus, state.month, state.year],
  )

  /**
   * Save one quick-add entry (or retry a failed one) optimistically.
   *
   * On failure the entry is kept here, in this page's state and on the
   * device, rather than in the quick-add box: the box may already be closed,
   * and the entry must outlive it.
   */
  const saveQuick = useCallback(
    async (payload: Record<string, unknown>, row: Transaction) => {
      // Show it now if it belongs to the cycle on screen; a row dated
      // into another cycle is only announced, as before.
      let here = false
      try {
        const c = cycleMonthYearForDate(isoDate(row.date), state.fintracker)
        here = c.month === state.month && c.year === state.year
      } catch {
        /* unparseable date: let the server decide */
      }
      if (here) dispatch({ type: 'ADD_ROW', payload: row })
      savingCount.current += 1
      try {
        const id = await api.addRow(payload)
        if (here) dispatch({ type: 'CONFIRM_ROW', payload: { from: row.id, to: id } })
        dropDraft(row.id)
        rememberMode(row.c, row.m)
        const rowsNow = here
          ? [...rowsRef.current.filter(r => r.id !== row.id && r.id !== id), { ...row, id }]
          : []
        const note = here && row.t === 'Expense' ? budgetNote(row.c, rowsNow) : ''
        const what = `${money.format(row.a)} ${row.desc || row.c}`
        showStatus(
          savedStatus(row.date, what),
          { label: 'Undo', run: () => void undoAdd({ ...row, id }) },
          note || undefined,
        )
      } catch (e) {
        if (here) dispatch({ type: 'REMOVE_ROW', payload: row.id })
        const msg = e instanceof Error ? e.message : 'Save failed'
        keepDraft({ id: row.id, payload, row, error: msg, at: Date.now() })
        showStatus(`⚠ ${msg} — entry kept: Retry, Edit or Discard it above the list`)
        throw e
      } finally {
        savingCount.current -= 1
      }
      // Reconcile quietly (server-side mirrors, other devices) once the
      // last entry in a burst has landed. Rows still pending survive it.
      if (savingCount.current === 0) void loadMonth(state.month, state.year, { quiet: true })
    },
    [budgetNote, dispatch, dropDraft, keepDraft, loadMonth, money, savedStatus, showStatus, state.fintracker, state.month, state.year, undoAdd],
  )

  /** Drafts being retried right now, so a double tap does not send twice. */
  const [retrying, setRetrying] = useState<string[]>([])
  const retryDraft = useCallback(
    (d: FailedDraft) => {
      if (retrying.includes(d.id)) return
      setRetrying(r => [...r, d.id])
      void saveQuick(d.payload, d.row)
        .catch(() => {
          /* kept again by saveQuick, with the new error */
        })
        .finally(() => setRetrying(r => r.filter(x => x !== d.id)))
    },
    [retrying, saveQuick],
  )

  // Read at render: a toast only ever appears after the card has laid out.
  const quickTop = quickOpen && tab !== 'bud' ? quickPopRef.current?.getBoundingClientRect().top : undefined

  return (
    <div className="monthly-wrap">
      {/* Month nav sub-header */}
      <nav className="nav-sub">
        <div className="nav-month" style={{ flex: 1, justifyContent: 'center' }}>
          <button type="button" className="nav-arrow" onClick={() => changeMonth(-1)} aria-label="Previous month"><ChevronLeft size={16} /></button>
          {/* Off the current cycle, one tap brings you back; on it, the same
              tap opens a picker for any of the last two years. */}
          <button
            type="button"
            className="nav-ml nav-ml-btn"
            onClick={() => (onCurrent ? setMonthPickOpen(true) : goMonth(current))}
            aria-label={onCurrent ? `${state.month} ${state.year} — choose a month` : `Back to ${current.month} ${current.year}`}
            data-testid="month-name"
          >
            {state.month} {state.year}
            <div style={{ fontSize: 9, opacity: .65, fontWeight: 400 }}>
              {onCurrent ? cycleSubtitle(state.month, state.year, state.fintracker) : `Tap for ${current.month} ${current.year}`}
            </div>
          </button>
          <button type="button" className="nav-arrow" onClick={() => changeMonth(1)} aria-label="Next month"><ChevronRight size={16} /></button>
        </div>
      </nav>

      <BottomNav tab={tab} onTab={goTab} />

      {failedDrafts.length > 0 && (
        <div className="alert a-warn" role="alert" style={{ margin: '8px 12px 0' }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>
            {failedDrafts.length === 1 ? '1 entry was not saved' : `${failedDrafts.length} entries were not saved`}
          </div>
          {failedDrafts.map(d => {
            const busy = retrying.includes(d.id)
            return (
              <div
                key={d.id}
                data-failed-draft={d.id}
                style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '6px 0', borderTop: '1px solid #FDE68A' }}
              >
                <div style={{ flex: '1 1 160px', minWidth: 0 }}>
                  <div style={{ fontWeight: 500 }}>
                    {money.format(d.row.a)} · {d.row.desc || d.row.c} · {d.row.c} · {d.row.m} · {d.row.date}
                  </div>
                  <div style={{ fontSize: 12, opacity: 0.85 }}>{d.error}</div>
                </div>
                <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
                <button type="button" className="btn btn-sm btn-green" disabled={busy} onClick={() => retryDraft(d)}>
                  {busy ? 'Saving…' : 'Retry'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-cancel"
                  disabled={busy}
                  onClick={() => openForm({ ...d.row, id: '' }, { draftId: d.id })}
                >
                  Edit
                </button>
                <button type="button" className="btn btn-sm btn-cancel" disabled={busy} onClick={() => dropDraft(d.id)}>
                  Discard
                </button>
                </div>
              </div>
            )
          })}
          <div style={{ fontSize: 12, opacity: 0.85, marginTop: 4 }}>
            If a save timed out it may have reached the server anyway — Retry never adds it twice.
          </div>
        </div>
      )}

      <main>
        {tab === 'dash' && (
          <Dashboard
            onCategoryClick={cat => { dispatch({ type: 'SET_CAT_FILTER', payload: cat }); goTab('txns') }}
            onTypeClick={type => {
              dispatch({ type: 'SET_SEARCH', payload: '' })
              dispatch({ type: 'SET_FILTER', payload: type })
              goTab('txns')
            }}
            onReminderClick={openReminder}
          />
        )}
        {tab === 'txns' && (
          <Transactions
            onEdit={r => {
              // Still saving: the server may not have it yet.
              if (state.pendingIds.includes(r.id)) return
              openForm(r)
            }}
            onDuplicate={r => openForm(duplicateOf(r))}
          />
        )}
        {tab === 'bud'  && <Budget showStatus={showStatus} onCategoryClick={cat => { dispatch({ type:'SET_CAT_FILTER', payload:cat }); goTab('txns') }} />}
      </main>

      {/* Quick add, floating. Rendered here rather than inside a tab so it is
          reachable from the dashboard, which is where you usually are when you
          remember a spend. */}
      {quickOpen && tab !== 'bud' && (
        <div
          ref={quickPopRef}
          className="quickadd-pop"
          style={keyboardInset ? { bottom: keyboardInset + 8 } : undefined}
        >
          <QuickAddBar
            month={state.month}
            year={state.year}
            categories={expenseCategoryOptions}
            incomeCategories={incomeCategoryOptions}
            modes={paymentModeOptions}
            initialText={quickPrefill}
            combos={combos}
            suggestMode={suggestMode}
            onClose={() => { setQuickOpen(false); setQuickPrefill('') }}
            onSubmit={saveQuick}
            onExpand={draft => {
              setQuickOpen(false)
              openForm(draft)
            }}
          />
        </div>
      )}

      {/* Two buttons rather than one that opens a menu: quick add and the full
          form are both one tap, and neither hides behind the other. The stack
          collapses to the single plus on Budget, which has no quick path. */}
      {!(quickOpen && tab !== 'bud') && (
        <div className="fab-stack">
          {tab !== 'bud' && (
            <button
              type="button"
              className="fab fab--mini"
              onClick={() => setQuickOpen(true)}
              title="Quick add"
              aria-label="Quick add a transaction"
            >
              <Zap size={18} />
            </button>
        )}
        <button
          type="button"
          className="fab"
          onClick={() => {
            if (tab === 'bud') {
              setBudgetAddOpen(true)
              return
            }
            openForm(null)
          }}
          title={tab === 'bud' ? 'Add budget' : 'Add transaction'}
          aria-label={tab === 'bud' ? 'Add budget' : 'Add transaction'}
        >
          <Plus size={24} />
        </button>
      </div>
      )}

      {budgetAddOpen && (
        <SheetBackdrop onClose={closeBudgetAdd}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="modal-hd modal-hd--blue">
              <span className="modal-title">Add Budget</span>
              <button className="modal-close" aria-label="Close" onClick={closeBudgetAdd}><XIcon size={16} /></button>
            </div>
            <div className="modal-body">
              <div>
                <div style={{fontSize:12,fontWeight:550,color:'var(--muted)',marginBottom:5,textTransform:'uppercase',letterSpacing:.4}}>Budget name</div>
                <input
                  className="form-inp"
                  type="text"
                  placeholder="e.g. Groceries"
                  value={budgetName}
                  onChange={e => setBudgetName(e.target.value)}
                  autoFocus
                />
              </div>
              <div>
                <div style={{fontSize:12,fontWeight:550,color:'var(--muted)',marginBottom:5,textTransform:'uppercase',letterSpacing:.4}}>{`Budget amount (${money.currency})`}</div>
                <input className="form-inp" type="number" placeholder={money.zeroPlaceholder} value={budgetVal} onChange={e => setBudgetVal(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') addBudget() }} />
              </div>
              <BudgetMonthRangeFields
                startMonth={budgetStartMonth}
                endMonth={budgetEndMonth}
                onStartChange={setBudgetStartMonth}
                onEndChange={setBudgetEndMonth}
                monthOptions={budgetMonthOptions}
                defaultMonthKey={monthYearApiKey(state.month, state.year)}
              />
            </div>
            <div className="modal-foot">
              <div className="modal-foot-l" />
              <button className="btn btn-sm btn-cancel" onClick={closeBudgetAdd}>Cancel</button>
              <button className="btn btn-sm btn-green" onClick={addBudget} disabled={budgetSaving}>
                {budgetSaving ? '…' : 'Save'}
              </button>
            </div>
          </div>
        </SheetBackdrop>
      )}

      {modalOpen && (
        <TransactionModal
          key={`${editRow?.id || 'new'}-${modalNonce}-${paymentModeOptions.join('|')}--${transferTargetOptions.join('|')}`}
          row={editRow}
          month={state.month} year={state.year}
          api={api}
          paymentModeOptions={paymentModeOptions}
          transferTargetOptions={transferTargetOptions}
          expenseCategoryOptions={expenseCategoryOptions}
          incomeCategoryOptions={incomeCategoryOptions}
          amountLabel={`Amount (${money.currency})`}
          amountPlaceholder={money.zeroPlaceholder}
          refOptions={refOptions}
          refNewOptions={LENDING_NEW_REF_OPTIONS}
          newRowId={modalNewId}
          defaultCategory={lastCategory(state.rows, expenseCategoryOptions)}
          suggestMode={suggestMode}
          parseAmount={parseAmountShorthand}
          onClose={() => setModalOpen(false)}
          onSaved={async (saved) => {
            setModalOpen(false)
            const deleted = !saved && editRow?.id ? editRow : null
            if (deleted) dispatch({ type: 'REMOVE_ROW', payload: deleted.id })
            // A failed quick-add entry fixed in the form is now saved.
            if (modalDraftId) dropDraft(modalDraftId)
            if (saved?.c !== undefined && saved.m) rememberMode(saved.c, saved.m)
            await loadMonth(state.month, state.year, { quiet: true })
            if (deleted) {
              showStatus(`Deleted ${money.format(deleted.a)} ${deleted.desc || deleted.c}`, {
                label: 'Undo',
                run: () => void undoDelete(deleted),
              })
            } else {
              showStatus(savedStatus(saved?.date))
            }
          }}
          showStatus={showPlainStatus}
        />
      )}

      {monthPickOpen && (
        <SheetBackdrop onClose={() => setMonthPickOpen(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Choose a month" onClick={e => e.stopPropagation()}>
            <div className="modal-hd modal-hd--blue">
              <span className="modal-title">Choose a month</span>
              <button type="button" className="modal-close" aria-label="Close" onClick={() => setMonthPickOpen(false)}>
                <XIcon size={18} />
              </button>
            </div>
            <div className="modal-body">
              <div className="month-pick-grid">
                {pickableMonths.map(m => {
                  const active = m.month === state.month && m.year === state.year
                  return (
                    <button
                      key={`${m.month}-${m.year}`}
                      type="button"
                      className={`month-pick-btn${active ? ' active' : ''}`}
                      aria-pressed={active}
                      onClick={() => goMonth(m)}
                    >
                      {m.month} {m.year}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        </SheetBackdrop>
      )}

      {snackbar && (
        <div
          key={snackbar.key}
          className={`fintracker-snackbar${snackbar.action ? ' fintracker-snackbar--action' : ''}`}
          role="status"
          aria-live="polite"
          data-variant={snackbar.variant}
          // Above the quick-add card while it is open, never on top of the box.
          style={quickTop !== undefined ? { bottom: Math.round(window.innerHeight - quickTop + 10) } : undefined}
        >
          <span className="snack-msg">
            {snackbar.msg}
            {snackbar.sub && <span className="snack-sub">{snackbar.sub}</span>}
          </span>
          {snackbar.action && (
            <button type="button" className="snack-undo" onClick={snackbar.action.run}>
              {snackbar.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
