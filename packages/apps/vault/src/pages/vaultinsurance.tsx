import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  Copy, Search, ShieldPlus, Plus, HeartPulse, Shield, Sparkles,
  Car, ExternalLink, Home, Plane, ReceiptText, Wallet, AppWindow,
} from 'lucide-react'
import { api, type PersonRow, type RawInsuranceRow, type RawInsurancePremiumRow } from '../api'
import {
  FilterChips, FormField, HoldingCard, KpiCard, KpiGrid, LoadingState,
  ModalActions, ModalShell, SearchField, SectionBlock, SectionChip, Spacer,
  openExternal, ConfirmDialog,
} from '../ui'
import { copyToClipboard } from '../clipboard'
import { useVaultToast } from '../components/VaultToast'
import {
  indiaToday,
  POLICY_TYPES, POLICY_TYPE_LABELS, PREMIUM_MODES, PREMIUM_MODE_LABELS,
  policyTypeFields, policyTypeLabel as sharedPolicyTypeLabel,
} from '@fintracker-vault/utils'
import { INR } from '../utils'
import { IconButton } from '../components/secrets'
import { DetailActions, DetailFooter, LinkRow, LinkSection, useOpenParam, useOpenVaultItem } from '../components/vaultLinks'

const KPI_ICON = 16

type InsuranceTab = 'policies' | 'premiums'

/** Only these are offered; the server rejects anything else. */
const STATUSES = ['active', 'lapsed', 'paid_up', 'matured'] as const
const STATUS_LABELS: Record<string, string> = {
  active: 'Active',
  lapsed: 'Lapsed',
  paid_up: 'Paid-up',
  matured: 'Matured',
}

/** Picker value for "Not in list — type a name". */
const OTHER_PERSON = '__other__'

type InsuranceFormState = {
  id: string
  /** '' (nobody), a person's uuid, or OTHER_PERSON with `policy_owner` typed. */
  holder_pick: string
  /** A nominee who isn't in Persons, named in `nominee_name`. */
  nominee_other: boolean
  policy_type: string
  plan_name: string
  insurer: string
  app_uuid: string
  policy_number: string
  policy_owner: string
  premium_amount: string
  premium_mode: string
  payment_method: string
  policy_term: string
  issue_date: string
  maturity_date: string
  sum_assured: string
  cash_value: string
  nominee_name: string
  notes: string
  person_uuid: string
  status: string
  paid_premiums_opening: string
  premium_payment_term_years: string
  renews: boolean
  ecard_url: string
  member_uuids: string[]
  nominee_uuids: string[]
}

const EMPTY_FORM: InsuranceFormState = {
  id: '',
  holder_pick: '',
  nominee_other: false,
  policy_type: 'life',
  plan_name: '',
  insurer: '',
  app_uuid: '',
  policy_number: '',
  policy_owner: '',
  premium_amount: '',
  premium_mode: '',
  payment_method: '',
  policy_term: '',
  issue_date: '',
  maturity_date: '',
  sum_assured: '',
  cash_value: '',
  nominee_name: '',
  notes: '',
  person_uuid: '',
  status: 'active',
  paid_premiums_opening: '',
  premium_payment_term_years: '',
  renews: false,
  ecard_url: '',
  member_uuids: [],
  nominee_uuids: [],
}

function toForm(row: RawInsuranceRow): InsuranceFormState {
  return {
    id: row.id || '',
    // A linked person wins; a free-text owner alone means "not in the list".
    holder_pick: row.person_uuid ? row.person_uuid : (row.policy_owner || '').trim() ? OTHER_PERSON : '',
    nominee_other: Boolean((row.nominee_name || '').trim()),
    policy_type: row.policy_type || 'life',
    plan_name: row.plan_name || '',
    insurer: row.insurer || '',
    app_uuid: row.app_uuid || '',
    policy_number: row.policy_number || '',
    policy_owner: row.policy_owner || '',
    premium_amount: row.premium_amount === undefined || row.premium_amount === null ? '' : String(row.premium_amount),
    premium_mode: row.premium_mode || '',
    payment_method: row.payment_method || '',
    policy_term: row.policy_term || '',
    issue_date: toDateInput(row.issue_date || ''),
    maturity_date: toDateInput(row.maturity_date || ''),
    sum_assured: row.sum_assured === undefined || row.sum_assured === null ? '' : String(row.sum_assured),
    cash_value: row.cash_value === undefined || row.cash_value === null ? '' : String(row.cash_value),
    nominee_name: row.nominee_name || '',
    notes: row.notes || '',
    person_uuid: row.person_uuid || '',
    status: row.status || 'active',
    paid_premiums_opening: row.paid_premiums_opening ? String(row.paid_premiums_opening) : '',
    premium_payment_term_years: row.premium_payment_term_years ? String(row.premium_payment_term_years) : '',
    renews: Boolean(row.renews),
    ecard_url: row.ecard_url || '',
    member_uuids: row.member_uuids || [],
    nominee_uuids: row.nominee_uuids || [],
  }
}

function INRInput(value: string) {
  if (!value.trim()) return '-'
  const num = Number(value)
  return Number.isFinite(num) ? INR(num) : value
}

function toDateInput(value: string) {
  const raw = value.trim()
  if (!raw) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  const dmmy = raw.match(/^(\d{2})-([A-Za-z]{3})-(\d{2})$/)
  if (dmmy) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
    const monthIndex = months.findIndex(m => m.toLowerCase() === dmmy[2].toLowerCase())
    if (monthIndex !== -1) return `20${dmmy[3]}-${String(monthIndex + 1).padStart(2, '0')}-${dmmy[1]}`
  }
  const dt = new Date(raw)
  if (!Number.isNaN(dt.getTime())) {
    const y = String(dt.getFullYear()).padStart(4, '0')
    const m = String(dt.getMonth() + 1).padStart(2, '0')
    const d = String(dt.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return ''
}

function fmtDate(value: string) {
  const raw = value.trim()
  if (!raw) return '-'
  const dt = new Date(raw)
  if (Number.isNaN(dt.getTime())) return raw
  const d = String(dt.getDate()).padStart(2, '0')
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][dt.getMonth()]
  const y = String(dt.getFullYear()).slice(-2)
  return `${d}-${m}-${y}`
}

function policyTypeLabel(value: string) {
  return sharedPolicyTypeLabel(value) || '-'
}

function policyTypeIcon(value: string) {
  switch (value.trim().toLowerCase()) {
    case 'health': return <HeartPulse size={14} />
    case 'life': return <Shield size={14} />
    case 'term': return <Sparkles size={14} />
    case 'accident': return <ShieldPlus size={14} />
    case 'motor': return <Car size={14} />
    case 'travel': return <Plane size={14} />
    case 'home': return <Home size={14} />
    default: return <ShieldPlus size={14} />
  }
}

/**
 * How a due date reads on the card.
 *
 * A negative `days_until_due` is the whole point of the feature — a premium you
 * did not pay is overdue, not quietly renewed — so it gets the loudest tone.
 */
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "12 Dec", with the year only when it isn't this year: "12 Dec 2027". */
function shortDay(iso: string): string {
  const m = (iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return fmtDate(iso)
  const label = `${parseInt(m[3], 10)} ${SHORT_MONTHS[parseInt(m[2], 10) - 1] ?? ''}`
  return m[1] === indiaToday().slice(0, 4) ? label : `${label} ${m[1]}`
}

/** "₹24,500", or '' when the policy has no premium figure. */
function premiumText(row: RawInsuranceRow): string {
  const n = Number(row.premium_amount)
  return String(row.premium_amount ?? '').trim() !== '' && Number.isFinite(n) && n > 0 ? INR(n) : ''
}

/**
 * The card's headline: what is due, when, and how much — "Due 12 Dec · ₹24,500".
 *
 * A negative `days_until_due` is the whole point of the feature — a premium you
 * did not pay is overdue, not quietly renewed — so it gets the loudest tone.
 */
function dueBadge(row: RawInsuranceRow): { text: string; tone: string } | null {
  // Lapsed, paid-up and matured policies have nothing to pay: no due date and
  // no overdue chip (the status chip says what they are).
  if ((row.status || 'active') !== 'active') return null
  const d = row.days_until_due
  if (!row.next_due || d === null || d === undefined) {
    if ((row.premium_mode || '').toLowerCase().startsWith('single')) {
      return { text: 'Single premium', tone: 'muted' }
    }
    if (!row.issue_date) return { text: 'Set an issue date to track dues', tone: 'muted' }
    return null
  }
  const amt = premiumText(row)
  const withAmt = (t: string) => (amt ? `${t} · ${amt}` : t)
  const when = shortDay(row.next_due)
  if (d < 0) return { text: withAmt(`Overdue · was due ${when}`), tone: 'red' }
  if (d === 0) return { text: withAmt('Due today'), tone: 'red' }
  if (d <= 7) return { text: `${withAmt(`Due ${when}`)} · in ${d}d`, tone: 'red' }
  if (d <= 30) return { text: withAmt(`Due ${when}`), tone: 'amber' }
  // A renewing policy's next date is when it rolls over, not just the next
  // instalment — worth naming, because that is when the premium can change.
  if (row.renews && row.maturity_date && row.next_due > row.maturity_date) {
    return { text: withAmt(`Renews ${when}`), tone: 'muted' }
  }
  return { text: withAmt(`Next due ${when}`), tone: 'muted' }
}

/**
 * Overdue first, then the soonest due; active policies with no due date after
 * those; lapsed, paid-up and matured last. Editing a policy no longer moves it.
 */
function byNextDue(a: RawInsuranceRow, b: RawInsuranceRow): number {
  const rank = (r: RawInsuranceRow) =>
    (r.status || 'active') !== 'active' ? 2 : r.days_until_due === null || r.days_until_due === undefined ? 1 : 0
  const ra = rank(a)
  const rb = rank(b)
  if (ra !== rb) return ra - rb
  if (ra === 0) {
    const diff = (a.days_until_due as number) - (b.days_until_due as number)
    if (diff) return diff
  }
  return (a.plan_name || '').localeCompare(b.plan_name || '')
}

function sumLabel(policyType: string): string {
  return policyTypeFields(policyType).sumLabel
}

function calcPolicyTerm(issueDate: string, maturityDate: string): string {
  if (!issueDate.trim() || !maturityDate.trim()) return '-'
  try {
    const [issueY, issueM, issueD] = issueDate.split('-').map(Number)
    const [maturityY, maturityM, maturityD] = maturityDate.split('-').map(Number)
    if (!issueY || !issueM || !issueD || !maturityY || !maturityM || !maturityD) return '-'
    let years = maturityY - issueY
    if (maturityM < issueM || (maturityM === issueM && maturityD < issueD)) years--
    return `${years} Years`
  } catch {
    return '-'
  }
}

function openInNewTab(url: string) {
  openExternal(url)
}

type AppRow = { app_uuid: string; app_name: string; app_link?: string; logo?: string }

/**
 * One policy, at a glance.
 *
 * The card used to carry six stat values, three stacked elements in the corner
 * and the full list of covered people in the subtitle, which made every policy
 * look equally urgent and none of it readable. It now answers only the four
 * questions you actually scan for — what it is, who it covers, what it costs,
 * and whether it needs you — and everything else lives one tap away in the
 * detail sheet.
 */
function PolicyCard({
  row,
  covers,
  app,
  onOpen,
}: {
  row: RawInsuranceRow
  covers: string
  app?: AppRow
  onOpen: () => void
}) {
  const badge = dueBadge(row)
  const cadence = row.premium_mode_label || row.premium_mode
  const status = String(row.status || 'active')

  return (
    <HoldingCard
      className="policy-card"
      title={row.plan_name || 'Untitled Policy'}
      /* The policy number is the thing you quote to the insurer and the thing
         you search for, so it gets its own full-width line directly under the
         name rather than a cramped third of a stat grid. The insurer is not
         repeated here — it is already the logo, and usually the first words of
         the plan name too. */
      subtitle={row.policy_number || 'No policy number'}
      icon={
        app?.logo ? (
          <img src={app.logo} alt="" style={{ width: 20, height: 20, objectFit: 'contain', display: 'block' }} />
        ) : (
          policyTypeIcon(row.policy_type)
        )
      }
      iconBackground
      leftLabel={cadence ? `Premium · ${cadence}` : 'Premium'}
      leftValue={INRInput(String(row.premium_amount ?? ''))}
      centerLabel={sumLabel(row.policy_type)}
      centerValue={INRInput(String(row.sum_assured ?? ''))}
      /* Paid / remaining / last paid live in the detail sheet now: the card
         answers what it is, who it covers, and what is due when. */
      rightLabel="Covers"
      rightValue={covers || '—'}
      /* The due state gets its own line rather than a corner it has to share.
         It is the one thing on the card that can need action, so it reads as a
         sentence instead of competing with the icon for space. */
      chips={
        <>
          {badge && (
            <span className={`policy-chip policy-chip--${badge.tone}`}>{badge.text}</span>
          )}
          {status !== 'active' && (
            <span className="policy-chip policy-chip--muted">
              {STATUS_LABELS[status] || status}
            </span>
          )}
        </>
      }
      accentTone={badge?.tone === 'red' ? 'red' : 'navy'}
      onClick={onOpen}
    />
  )
}

export default function VaultInsurancePage() {
  const [tab, setTab] = useState<InsuranceTab>('policies')
  const [statusFilter, setStatusFilter] = useState('Active')
  const [premiums, setPremiums] = useState<RawInsurancePremiumRow[]>([])
  const [premiumMode, setPremiumMode] = useState<'add' | 'edit' | null>(null)
  const [premiumForm, setPremiumForm] = useState({ id: '', policy_id: '', date: '', amount: '', note: '' })
  const [rows, setRows] = useState<RawInsuranceRow[]>([])
  const [persons, setPersons] = useState<PersonRow[]>([])
  const [apps, setApps] = useState<Array<{ app_uuid: string; app_name: string; app_link?: string; logo?: string }>>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState<'add' | 'edit' | null>(null)
  const [form, setForm] = useState<InsuranceFormState>(EMPTY_FORM)
  const [editingId, setEditingId] = useState('')
  const [saving, setSaving] = useState(false)
  const [detail, setDetail] = useState<RawInsuranceRow | null>(null)
  const toast = useVaultToast()
  /** The premium row waiting for "Remove"/"Unlink" to be confirmed. */
  const [removeTarget, setRemoveTarget] = useState<RawInsurancePremiumRow | null>(null)
  const [deleteId, setDeleteId] = useState('')
  const [deleteConfirm, setDeleteConfirm] = useState(false)
  const openItem = useOpenVaultItem()

  const load = async () => {
    setLoading(true)
    setError('')
    try {
      const [insuranceRows, appRows, personRows, premiumRows] = await Promise.all([
        api.getInsuranceEntries(),
        api.getApps(),
        api.getPersons(),
        api.getInsurancePremiums(),
      ])
      setRows(insuranceRows)
      // An open detail sheet shows the fresh row (paid count, next due) after a save.
      setDetail(d => (d ? insuranceRows.find(r => r.id === d.id) ?? null : d))
      setPremiums(premiumRows)
      setPersons(personRows)
      setApps(appRows.map(app => ({ app_uuid: app.app_uuid, app_name: app.app_name, app_link: app.app_link, logo: app.logo })))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load insurance')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void load() }, [])

  useOpenParam(!loading, id => {
    const row = rows.find(r => r.id === id)
    if (!row) return false
    // Show it even if the status chip would hide it.
    if (statusFilter !== 'All' && (row.status || 'active') !== (STATUSES.find(st => STATUS_LABELS[st] === statusFilter) ?? 'active')) {
      setStatusFilter('All')
    }
    setTab('policies')
    setDetail(row)
    return true
  })

  const personName = useMemo(() => {
    const m = new Map<string, string>()
    persons.forEach(pr => m.set(pr.person_uuid, pr.name || ''))
    return m
  }, [persons])

  const statusCounts = useMemo(() => {
    const c: Record<string, number> = { All: rows.length }
    for (const st of STATUSES) c[STATUS_LABELS[st]] = rows.filter(r => (r.status || 'active') === st).length
    return c
  }, [rows])

  /**
   * Chips default to Active for the same reason loans and subscriptions do:
   * opening on everything buries the policies you are actually paying for
   * behind the ones you closed years ago.
   */
  const statusItems = useMemo(
    () => ['Active', 'All', ...STATUSES.filter(s => s !== 'active').map(s => STATUS_LABELS[s])]
      .map(l => `${l} (${statusCounts[l] ?? 0})`),
    [statusCounts],
  )
  const activeChip = useMemo(
    () => statusItems.find(i => i.startsWith(statusFilter)) ?? statusItems[0],
    [statusItems, statusFilter],
  )

  const statusRows = useMemo(() => {
    const sorted = [...rows].sort(byNextDue)
    if (statusFilter === 'All') return sorted
    const want = STATUSES.find(st => STATUS_LABELS[st] === statusFilter)
    return want ? sorted.filter(r => (r.status || 'active') === want) : sorted
  }, [rows, statusFilter])

  const kpis = useMemo(() => {
    const active = rows.filter(r => (r.status || 'active') === 'active')
    return {
      annualised: active.reduce((sum, r) => sum + (r.monthly_cost || 0) * 12, 0),
      dueSoon: active.filter(r => r.days_until_due !== null && r.days_until_due >= 0 && r.days_until_due <= 30).length,
      overdue: active.filter(r => r.days_until_due !== null && r.days_until_due < 0).length,
      activeCount: active.length,
    }
  }, [rows])

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return statusRows
    // Names, never internal ids.
    return statusRows.filter(row => [
      policyTypeLabel(row.policy_type),
      row.plan_name,
      row.insurer,
      apps.find(a => a.app_uuid === row.app_uuid)?.app_name || '',
      row.policy_number,
      row.policy_owner,
      row.nominee_name,
      row.notes,
      personName.get(row.person_uuid || '') || '',
      ...(row.member_uuids || []).map(u => personName.get(u) || ''),
      ...(row.nominee_uuids || []).map(u => personName.get(u) || ''),
    ].join(' ').toLowerCase().includes(q))
  }, [statusRows, search, personName, apps])

  const policyName = useMemo(() => {
    const m = new Map<string, string>()
    rows.forEach(r => m.set(r.id, r.plan_name || r.insurer || 'Policy'))
    return m
  }, [rows])

  /** Premiums newest-first, grouped by month — the shape the charges tab uses. */
  const premiumsByMonth = useMemo(() => {
    const groups = new Map<string, RawInsurancePremiumRow[]>()
    for (const row of [...premiums].sort((a, b) => (a.date < b.date ? 1 : -1))) {
      const key = (row.date || '').slice(0, 7)
      const list = groups.get(key)
      if (list) list.push(row)
      else groups.set(key, [row])
    }
    return [...groups.entries()]
  }, [premiums])

  const startAdd = () => {
    setMode('add')
    setEditingId('')
    setForm(EMPTY_FORM)
    setDeleteConfirm(false)
    setDeleteId('')
  }

  const startEdit = (row: RawInsuranceRow) => {
    setMode('edit')
    setEditingId(row.id)
    setForm(toForm(row))
    setDeleteConfirm(false)
    setDeleteId(row.id)
  }

  const closeForm = () => {
    setMode(null)
    setEditingId('')
    setForm(EMPTY_FORM)
    setDeleteConfirm(false)
    setDeleteId('')
  }

  const save = async () => {
    // Plan name and type are the only required fields. Real policies genuinely
    // lack the rest — the two LIC endowments have no nominee at all — and a form
    // that insists would force invented data into the vault, which is worse than
    // a blank. Every downstream calculation already handles absence: a missing
    // premium contributes 0 rather than being guessed, and a missing issue date
    // shows "set an issue date" rather than a wrong due date.
    if (!form.plan_name.trim()) {
      setError('Give the policy its plan name, e.g. "LIC Jeevan Anand"')
      return
    }
    if (form.holder_pick === OTHER_PERSON && !form.policy_owner.trim()) {
      setError("Type the policy holder's name, or pick someone from the list")
      return
    }
    const holder = holderFields()
    setSaving(true)
    setError('')
    try {
      const payload = {
        id: form.id || undefined,
        policy_type: form.policy_type.trim().toLowerCase(),
        plan_name: form.plan_name.trim(),
        insurer: form.insurer.trim(),
        app_uuid: form.app_uuid.trim(),
        policy_number: form.policy_number.trim(),
        policy_owner: holder.policy_owner,
        // Blank stays blank (saved as no figure), never ₹0.
        premium_amount: form.premium_amount.trim() === '' ? '' : Number(form.premium_amount),
        premium_mode: form.premium_mode.trim(),
        payment_method: form.payment_method.trim(),
        issue_date: form.issue_date.trim(),
        maturity_date: form.maturity_date.trim(),
        sum_assured: form.sum_assured.trim() === '' ? '' : Number(form.sum_assured),
        cash_value: form.cash_value.trim() === '' ? '' : Number(form.cash_value),
        // Ticking off "not in the list" clears the typed name; a hidden field is kept.
        nominee_name: typeFields.nominees && !form.nominee_other ? '' : form.nominee_name.trim(),
        notes: form.notes.trim(),
        person_uuid: holder.person_uuid,
        status: form.status,
        paid_premiums_opening: form.paid_premiums_opening ? Number(form.paid_premiums_opening) : 0,
        premium_payment_term_years: form.premium_payment_term_years
          ? Number(form.premium_payment_term_years)
          : null,
        renews: form.renews,
        ecard_url: form.ecard_url.trim(),
        // The whole set every time — the server replaces rather than diffs.
        member_uuids: form.member_uuids,
        nominee_uuids: form.nominee_uuids,
      }
      if (mode === 'edit') {
        await api.updateInsuranceEntry({ ...payload, id: editingId })
      } else {
        await api.addInsuranceEntry(payload)
      }
      await load()
      closeForm()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  const confirmDelete = async (targetId: string) => {
    if (!targetId) return
    setSaving(true)
    setError('')
    try {
      await api.deleteInsuranceEntry(targetId)
      await load()
      if (detail?.id === targetId) setDetail(null)
      if (mode) closeForm()
      toast.show('Policy deleted')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Delete failed')
    } finally {
      setSaving(false)
      setDeleteConfirm(false)
      setDeleteId('')
    }
  }

  /**
   * Which fields this policy type actually has an answer to.
   *
   * Hiding a field never clears it — a hidden value stays in form state and is
   * still sent on save, so switching type to look at something cannot silently
   * destroy data the policy really has.
   */
  const typeFields = policyTypeFields(form.policy_type)

  /**
   * One "Policy holder" picker over the two stored fields: a person links
   * `person_uuid`; "Not in list" stores the typed `policy_owner` with no link.
   * An unchanged pick keeps the stored owner text exactly as it was.
   */
  const holderFields = (): { person_uuid: string; policy_owner: string } => {
    const original = rows.find(r => r.id === editingId)
    if (form.holder_pick === OTHER_PERSON) return { person_uuid: '', policy_owner: form.policy_owner.trim() }
    if (!form.holder_pick) return { person_uuid: '', policy_owner: '' }
    if (mode === 'edit' && original && original.person_uuid === form.holder_pick) {
      return { person_uuid: form.holder_pick, policy_owner: (original.policy_owner || '').trim() }
    }
    return { person_uuid: form.holder_pick, policy_owner: personName.get(form.holder_pick) || '' }
  }

  const startAddPremium = (policyId = '') => {
    const policy = rows.find(r => r.id === policyId)
    setPremiumForm({
      id: '',
      policy_id: policyId,
      // India's date: `toISOString()` is UTC and said yesterday until 05:30 IST.
      date: indiaToday(),
      // Pre-fill the contracted premium; the user can correct it.
      amount: policy?.premium_amount ? String(policy.premium_amount) : '',
      note: '',
    })
    setError('')
    setPremiumMode('add')
  }

  /** Edit a premium recorded here. Mirrored (FinTracker) rows are edited on their transaction. */
  const startEditPremium = (row: RawInsurancePremiumRow) => {
    if (row.mirrored) return
    setPremiumForm({
      id: row.id,
      policy_id: row.policy_id,
      date: (row.date || '').slice(0, 10),
      amount: row.amount ? String(row.amount) : '',
      note: row.note || '',
    })
    setError('')
    setPremiumMode('edit')
  }

  const savePremium = async () => {
    if (!premiumForm.policy_id) {
      setError('Choose the policy this premium is for')
      return
    }
    const amount = Number(premiumForm.amount)
    if (!premiumForm.amount.trim() || !Number.isFinite(amount) || amount <= 0) {
      setError('Enter the amount paid, e.g. 24500')
      return
    }
    if (!premiumForm.date) {
      setError('Pick the date it was paid')
      return
    }
    setSaving(true)
    setError('')
    try {
      if (premiumMode === 'edit' && premiumForm.id) {
        await api.updateInsurancePremium({
          id: premiumForm.id,
          date: premiumForm.date,
          amount,
          note: premiumForm.note.trim(),
        })
      } else {
        await api.addInsurancePremium({
          policy_id: premiumForm.policy_id,
          date: premiumForm.date,
          amount,
          note: premiumForm.note.trim(),
        })
      }
      await load()
      setPremiumMode(null)
      toast.show(premiumMode === 'edit' ? 'Premium updated' : 'Premium recorded')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not record premium')
    } finally {
      setSaving(false)
    }
  }

  const removePremium = async (row: RawInsurancePremiumRow) => {
    setSaving(true)
    setError('')
    try {
      await api.deleteInsurancePremium(row.id)
      await load()
      setRemoveTarget(null)
      if (premiumMode === 'edit' && premiumForm.id === row.id) setPremiumMode(null)
      toast.show(row.mirrored ? 'Unlinked from FinTracker' : 'Premium removed')
    } catch (e) {
      setRemoveTarget(null)
      toast.show(e instanceof Error ? e.message : 'Could not remove premium', 'error')
    } finally {
      setSaving(false)
    }
  }

  const requestDelete = async (targetId: string) => {
    if (!targetId) return
    if (!deleteConfirm || deleteId !== targetId) {
      setDeleteId(targetId)
      setDeleteConfirm(true)
      return
    }
    await confirmDelete(targetId)
  }

  /**
   * The detail sheet, grouped rather than listed.
   *
   * It used to be 22 rows in the order they were written — status third,
   * insurer eleventh, the premium amount fifteenth — so finding anything meant
   * reading all of it. Now it runs identity, then people, then money, then
   * dates, which is the order the questions actually get asked in.
   *
   * The plan name and policy number are not here: they head the sheet.
   * Empty rows drop out, so a policy with no nominee simply has no nominee row.
   */
  const detailRows = detail
    ? ([
        // Identity
        ['Policy Type', policyTypeLabel(detail.policy_type)],
        ['Insurer', detail.insurer],
        ['Status', STATUS_LABELS[detail.status] || detail.status || ''],
        // People
        [
          'Policy Holder',
          (detail.person_uuid && personName.get(detail.person_uuid)) || detail.policy_owner || '',
        ],
        ['Covers', (detail.member_uuids || []).map(u => personName.get(u) || '').filter(Boolean).join(', ')],
        [
          'Nominees',
          // Linked people first; the free-text name is the fallback for someone
          // who is not in the registry.
          (detail.nominee_uuids || []).map(u => personName.get(u) || '').filter(Boolean).join(', ') ||
            detail.nominee_name ||
            '',
        ],
        // Money
        ['Premium', INRInput(String(detail.premium_amount ?? ''))],
        ['Premium Mode', detail.premium_mode_label || detail.premium_mode],
        ['Payment Method', detail.payment_method],
        [sumLabel(detail.policy_type), INRInput(String(detail.sum_assured ?? ''))],
        ['Cash Value', INRInput(String(detail.cash_value ?? ''))],
        // Dates and progress
        ['Issue Date', fmtDate(detail.issue_date)],
        [detail.renews ? 'Renews On' : 'Maturity Date', fmtDate(detail.maturity_date)],
        ['Policy Term', calcPolicyTerm(detail.issue_date, detail.maturity_date)],
        [
          'Premium Payment Term',
          detail.premium_payment_term_years ? `${detail.premium_payment_term_years} Years` : '',
        ],
        ['Premiums Paid', detail.premiums_progress || (detail.paid_count ? String(detail.paid_count) : '')],
        [
          detail.renews ? 'Remaining This Year' : 'Premiums Remaining',
          detail.premiums_remaining === null ? '' : String(detail.premiums_remaining),
        ],
        ['Last Premium Due', detail.last_payable_on ? fmtDate(detail.last_payable_on) : ''],
        ['Last Paid', detail.last_paid_on ? fmtDate(detail.last_paid_on) : ''],
        [detail.renews ? 'Next Due / Renewal' : 'Next Due', detail.next_due ? fmtDate(detail.next_due) : ''],
        // Everything else
        ['Linked App', apps.find(app => app.app_uuid === detail.app_uuid)?.app_name || ''],
        ['Notes', detail.notes],
      ].filter(([, value]) => String(value || '').trim().length > 0) as Array<[string, string]>)
    : []

  return (
    <div className="ui-kit-page-shell" style={{ paddingTop: 0 }}>
      <nav className="bottom-nav">
        <button type="button" className={`bottom-nav-item${tab === 'policies' ? ' active' : ''}`} onClick={() => setTab('policies')}>
          <span className="bottom-nav-icon"><Shield size={19} /></span>
          <span>Policies</span>
        </button>
        <button type="button" className={`bottom-nav-item${tab === 'premiums' ? ' active' : ''}`} onClick={() => setTab('premiums')}>
          <span className="bottom-nav-icon"><ReceiptText size={19} /></span>
          <span>Premiums</span>
        </button>
      </nav>

      {error && !mode && !premiumMode && !detail && <div className="settings-alert">⚠ {error}</div>}

      {tab === 'policies' && (
        <>
          <SectionBlock
            title="Insurance"
            icon={<ShieldPlus size={16} />}
            right={<SectionChip>{rows.length}</SectionChip>}
          >
            <div className="ui-stack">
              <KpiGrid>
                <KpiCard label="Annualised premium" value={INR(kpis.annualised)} icon={<Wallet size={KPI_ICON} />} />
                <KpiCard label="Active policies" value={String(kpis.activeCount)} icon={<Shield size={KPI_ICON} />} />
                <KpiCard label="Due in 30 days" value={String(kpis.dueSoon)} tone={kpis.dueSoon ? 'amber' : 'muted'} />
                <KpiCard label="Overdue" value={String(kpis.overdue)} tone={kpis.overdue ? 'red' : 'muted'} />
              </KpiGrid>
              <FilterChips
                items={statusItems}
                active={activeChip}
                onChange={label => setStatusFilter(label.replace(/ \(\d+\)$/, ''))}
              />
              <SearchField
                value={search}
                placeholder="Search policies..."
                onChange={setSearch}
                onClear={() => setSearch('')}
                prefix={<Search size={14} />}
              />
              <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                {filteredRows.length} visible of {rows.length} policies
              </div>
            </div>
          </SectionBlock>
          <Spacer size={12} />

          {loading ? (
            <LoadingState variant="section" />
          ) : (
            <div className="ui-stack">
              {filteredRows.length === 0 ? (
                <div className="vault-empty">
                  {rows.length === 0
                    ? 'No insurance policies yet. Add one with the plus button.'
                    : 'No policies match this filter.'}
                </div>
              ) : (
                filteredRows.map(row => {
                  const members = (row.member_uuids || []).map(u => personName.get(u) || '').filter(Boolean)
                  const names = members.length
                    ? members
                    : [(row.person_uuid && personName.get(row.person_uuid)) || row.policy_owner || ''].filter(Boolean)
                  // A family floater can cover six people; naming them all turns
                  // the subtitle into a paragraph. Two plus a count reads at a glance.
                  const covers =
                    names.length > 2 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', ')
                  return (
                    <PolicyCard
                      key={row.id}
                      row={row}
                      covers={covers}
                      app={apps.find(item => item.app_uuid === row.app_uuid)}
                      onOpen={() => setDetail(row)}
                    />
                  )
                })
              )}
            </div>
          )}
        </>
      )}

      {tab === 'premiums' && (
        <>
          <SectionBlock
            title="Premiums paid"
            icon={<ReceiptText size={16} />}
            right={<SectionChip>{premiums.length}</SectionChip>}
          >
            <div style={{ fontSize: 11, color: 'var(--muted)' }}>
              Premiums recorded against a policy. Ones marked <em>From transaction</em> came from
              FinTracker and are edited there.
            </div>
          </SectionBlock>
          <Spacer size={12} />

          {loading ? (
            <LoadingState variant="section" />
          ) : premiums.length === 0 ? (
            <div style={{ padding: '18px 14px', color: 'var(--muted)', fontSize: 13, fontWeight: 550, textAlign: 'center' }}>
              No premiums recorded yet.
            </div>
          ) : (
            <div className="ui-stack">
              {premiumsByMonth.map(([month, list]) => (
                <div key={month}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '4px 2px 8px' }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>
                      {month ? fmtDate(`${month}-01`).slice(3) : 'Undated'}
                    </div>
                    <div style={{ fontSize: 12, fontWeight: 600 }}>
                      {INR(list.reduce((sum, r) => sum + (r.amount || 0), 0))}
                    </div>
                  </div>
                  <div className="ui-stack">
                    {list.map(row => (
                      <HoldingCard
                        key={row.id}
                        title={policyName.get(row.policy_id) || 'Policy'}
                        subtitle={row.mirrored ? 'From transaction' : row.note || 'Recorded here'}
                        leftLabel="Amount"
                        leftValue={INR(row.amount || 0)}
                        centerLabel="Date"
                        centerValue={fmtDate(row.date)}
                        rightLabel="Source"
                        rightValue={row.mirrored ? 'FinTracker' : 'Manual'}
                        accentTone={row.mirrored ? 'amber' : 'navy'}
                        rightTop={
                          <button
                            type="button"
                            className="ui-kit-btn ui-kit-btn--soft"
                            onClick={() => setRemoveTarget(row)}
                            disabled={saving}
                            style={{ fontSize: 11 }}
                          >
                            {row.mirrored ? 'Unlink' : 'Remove'}
                          </button>
                        }
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <button
        type="button"
        className="ui-kit-btn ui-kit-btn--solid"
        onClick={() => (tab === 'premiums' ? startAddPremium() : startAdd())}
        style={{
          position: 'fixed',
          right: 16,
          bottom: 16,
          zIndex: 120,
          borderRadius: 999,
          minWidth: 0,
          width: 56,
          height: 56,
          padding: 0,
          boxShadow: '0 16px 32px rgba(var(--accent-rgb), .24)',
        }}
        aria-label={tab === 'premiums' ? 'Record premium' : 'Add insurance policy'}
        title={tab === 'premiums' ? 'Record premium' : 'Add insurance policy'}
      >
        <Plus size={20} />
      </button>

      {mode && (
        <ModalShell
          title={mode === 'add' ? 'Add Insurance Policy' : 'Edit Insurance Policy'}
          onClose={closeForm}
          error={error}
          footer={
            <ModalActions
              secondaryLabel="Cancel"
              primaryLabel={mode === 'add' ? 'Add' : 'Save'}
              onSecondary={closeForm}
              onPrimary={save}
              leading={mode === 'edit' ? <button type="button" className="ui-kit-btn ui-kit-btn--solid btn-red" onClick={() => void requestDelete(editingId)} disabled={saving}>{saving ? 'Deleting…' : deleteConfirm && deleteId === editingId ? 'Confirm delete?' : 'Delete'}</button> : null}
              disabled={saving}
            />
          }
        >
          <form noValidate onSubmit={(e: FormEvent) => { e.preventDefault(); void save() }} style={{ display: 'grid', gap: 12 }}>
            <FormField label="Plan Name">
              <input className="form-inp" value={form.plan_name} onChange={e => setForm(f => ({ ...f, plan_name: e.target.value }))} />
            </FormField>
            <FormField label="Policy Type">
              <select
                className="form-inp"
                value={form.policy_type}
                onChange={e =>
                  setForm(f => ({
                    ...f,
                    policy_type: e.target.value,
                    // Seed the rollover behaviour from the type; still overridable below.
                    renews: policyTypeFields(e.target.value).defaultRenews,
                  }))
                }
              >
                {POLICY_TYPES.map(t => (
                  <option key={t} value={t}>{POLICY_TYPE_LABELS[t]}</option>
                ))}
              </select>
            </FormField>
            <FormField label="Insurer">
              <input className="form-inp" value={form.insurer} onChange={e => setForm(f => ({ ...f, insurer: e.target.value }))} />
            </FormField>
            <FormField label="Login app">
              <select className="form-inp" value={form.app_uuid} onChange={e => setForm(f => ({ ...f, app_uuid: e.target.value }))}>
                <option value="">None</option>
                {apps.map(app => (
                  <option key={app.app_uuid} value={app.app_uuid}>{app.app_name}</option>
                ))}
              </select>
            </FormField>
            <FormField label="Policy Number">
              <input className="form-inp" autoCapitalize="characters" autoComplete="off" autoCorrect="off" spellCheck={false} value={form.policy_number} onChange={e => setForm(f => ({ ...f, policy_number: e.target.value }))} />
            </FormField>
            <FormField label="Policy holder">
              <select
                className="form-inp"
                value={form.holder_pick}
                onChange={e => {
                  const v = e.target.value
                  setForm(f => ({ ...f, holder_pick: v, policy_owner: v === OTHER_PERSON ? f.policy_owner : f.policy_owner }))
                }}
              >
                <option value="">Choose…</option>
                {persons.map(pr => (
                  <option key={pr.person_uuid} value={pr.person_uuid}>{pr.name}</option>
                ))}
                {form.holder_pick && form.holder_pick !== OTHER_PERSON && !personName.has(form.holder_pick) ? (
                  <option value={form.holder_pick}>{form.policy_owner || 'Removed person'}</option>
                ) : null}
                <option value={OTHER_PERSON}>Not in list — type a name</option>
              </select>
            </FormField>
            {form.holder_pick === OTHER_PERSON && (
              <FormField label="Policy holder's name">
                <input className="form-inp" autoComplete="off" autoCapitalize="words" value={form.policy_owner} onChange={e => setForm(f => ({ ...f, policy_owner: e.target.value }))} />
              </FormField>
            )}
            <FormField label="Status">
              <select className="form-inp" value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value }))}>
                {STATUSES.map(st => (
                  <option key={st} value={st}>{STATUS_LABELS[st]}</option>
                ))}
              </select>
            </FormField>
            {typeFields.paymentTerm && (
            <FormField label="Premium payment term (years)">
              <input
                className="form-inp"
                inputMode="numeric"
                placeholder="Same as policy term"
                value={form.premium_payment_term_years}
                onChange={e => setForm(f => ({ ...f, premium_payment_term_years: e.target.value }))}
              />
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
                Only when you stop paying before the policy ends — a limited-pay plan. Leave blank
                for regular pay.
              </div>
            </FormField>
            )}
            <FormField label="Covers">
              <div style={{ display: 'grid', gap: 6, maxHeight: 168, overflowY: 'auto', padding: 8, border: '1px solid var(--border)', borderRadius: 10 }}>
                {persons.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>Add people in Persons first.</div>
                ) : (
                  persons.map(pr => (
                    <label key={pr.person_uuid} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                      <input
                        type="checkbox"
                        checked={form.member_uuids.includes(pr.person_uuid)}
                        onChange={e =>
                          setForm(f => ({
                            ...f,
                            member_uuids: e.target.checked
                              ? [...f.member_uuids, pr.person_uuid]
                              : f.member_uuids.filter(u => u !== pr.person_uuid),
                          }))
                        }
                      />
                      <span>{pr.name}</span>
                    </label>
                  ))
                )}
              </div>
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
                Everyone this policy covers. A group or family floater covers several.
              </div>
            </FormField>
            {typeFields.nominees && (
            <FormField label="Nominees">
              <div style={{ display: 'grid', gap: 6, maxHeight: 168, overflowY: 'auto', padding: 8, border: '1px solid var(--border)', borderRadius: 10 }}>
                {persons.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>Add people in Persons first.</div>
                ) : (
                  persons.map(pr => (
                    <label key={pr.person_uuid} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                      <input
                        type="checkbox"
                        checked={form.nominee_uuids.includes(pr.person_uuid)}
                        onChange={e =>
                          setForm(f => ({
                            ...f,
                            nominee_uuids: e.target.checked
                              ? [...f.nominee_uuids, pr.person_uuid]
                              : f.nominee_uuids.filter(u => u !== pr.person_uuid),
                          }))
                        }
                      />
                      <span>{pr.name}</span>
                    </label>
                  ))
                )}
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                  <input
                    type="checkbox"
                    data-testid="nominee-other"
                    checked={form.nominee_other}
                    onChange={e => setForm(f => ({ ...f, nominee_other: e.target.checked }))}
                  />
                  <span>Not in list — type a name</span>
                </label>
                {form.nominee_other && (
                  <input
                    className="form-inp"
                    aria-label="Nominee's name"
                    placeholder="Nominee's name"
                    autoComplete="off"
                    autoCapitalize="words"
                    value={form.nominee_name}
                    onChange={e => setForm(f => ({ ...f, nominee_name: e.target.value }))}
                  />
                )}
              </div>
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
                Who gets paid out — a different list from who is covered. Optional: a policy
                may genuinely have no nominee.
              </div>
            </FormField>
            )}
            <FormField label="Premium Amount">
              <input className="form-inp" inputMode="decimal" value={form.premium_amount} onChange={e => setForm(f => ({ ...f, premium_amount: e.target.value }))} />
            </FormField>
            <FormField label="Premium Mode">
              <select className="form-inp" value={form.premium_mode} onChange={e => setForm(f => ({ ...f, premium_mode: e.target.value }))}>
                <option value="">Select Mode</option>
                {PREMIUM_MODES.map(m => (
                  <option key={m} value={m}>{PREMIUM_MODE_LABELS[m]}</option>
                ))}
              </select>
            </FormField>
            <FormField label="Premiums already paid">
              <input
                className="form-inp"
                inputMode="numeric"
                value={form.paid_premiums_opening}
                onChange={e => setForm(f => ({ ...f, paid_premiums_opening: e.target.value }))}
              />
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
                Premiums paid before you started recording them here. Rows in the Premiums tab are
                added to this number, not counted instead of it.
              </div>
            </FormField>
            <FormField label="Payment Method">
              <input className="form-inp" autoComplete="off" value={form.payment_method} onChange={e => setForm(f => ({ ...f, payment_method: e.target.value }))} />
            </FormField>
            <FormField label="Issue Date">
              <input className="form-inp" type="date" value={form.issue_date} onChange={e => setForm(f => ({ ...f, issue_date: e.target.value }))} />
            </FormField>
            <FormField label={typeFields.endDateLabel}>
              <input className="form-inp" type="date" value={form.maturity_date} onChange={e => setForm(f => ({ ...f, maturity_date: e.target.value }))} />
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginTop: 6 }}>
                <input
                  type="checkbox"
                  checked={form.renews}
                  onChange={e => setForm(f => ({ ...f, renews: e.target.checked }))}
                />
                <span>Renews on this date rather than ending</span>
              </label>
            </FormField>
            <FormField label={typeFields.sumLabel}>
              <input className="form-inp" inputMode="decimal" value={form.sum_assured} onChange={e => setForm(f => ({ ...f, sum_assured: e.target.value }))} />
            </FormField>
            {typeFields.cashValue && (
              <FormField label="Cash Value">
                <input className="form-inp" inputMode="decimal" value={form.cash_value} onChange={e => setForm(f => ({ ...f, cash_value: e.target.value }))} />
                <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
                  Surrender value or vested bonus as last stated. Reported separately from
                  net worth, never folded into it.
                </div>
              </FormField>
            )}
            <FormField label="E-card / policy pack link">
              <input
                className="form-inp"
                type="url"
                inputMode="url"
                autoComplete="off"
                autoCapitalize="none"
                placeholder="https://…"
                value={form.ecard_url}
                onChange={e => setForm(f => ({ ...f, ecard_url: e.target.value }))}
              />
            </FormField>
            <FormField label="Notes">
              <textarea className="form-inp" rows={4} value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} />
            </FormField>
          </form>
        </ModalShell>
      )}

      {detail && (() => {
        const app = apps.find(item => item.app_uuid === detail.app_uuid)
        const history = premiums.filter(r => r.policy_id === detail.id).sort((x, y) => (x.date < y.date ? 1 : -1))
        const closeDetail = () => { setDetail(null); setError(''); setDeleteConfirm(false) }
        return (
        <ModalShell
          title={detail.plan_name || detail.policy_owner || 'Insurance Policy'}
          onClose={closeDetail}
          error={error}
          footer={
            <DetailFooter
              onClose={closeDetail}
              onEdit={() => {
                setDetail(null)
                startEdit(detail)
              }}
              deleteButton={<button type="button" className="ui-kit-btn ui-kit-btn--solid btn-red" onClick={() => void requestDelete(detail.id)} disabled={saving}>{saving ? 'Deleting…' : deleteConfirm && deleteId === detail.id ? 'Confirm delete?' : 'Delete'}</button>}
            />
          }
        >
          <div style={{ display: 'grid', gap: 12 }}>
            {/* Record a premium for this policy, open its app, view the e-card. */}
            <DetailActions>
              {(detail.status || 'active') === 'active' && (
                <button type="button" className="ui-kit-btn ui-kit-btn--solid" onClick={() => startAddPremium(detail.id)}>
                  <Plus size={14} />
                  <span>Record premium</span>
                </button>
              )}
              {app?.app_link ? (
                <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={() => openInNewTab(app.app_link || '')}>
                  <ExternalLink size={14} />
                  <span>Open {app.app_name}</span>
                </button>
              ) : null}
              {detail.ecard_url ? (
                <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={() => openInNewTab(detail.ecard_url)}>
                  <ExternalLink size={14} />
                  <span>View e-card</span>
                </button>
              ) : null}
            </DetailActions>
            {(() => {
              const badge = dueBadge(detail)
              return badge ? <div><span className={`policy-chip policy-chip--${badge.tone}`}>{badge.text}</span></div> : null
            })()}
            {/* Identity heads the sheet: the plan you are looking at, and the
                number you quote to the insurer. The number is the one field
                anyone needs to copy, so the button lives with it. */}
            <div style={{ display: 'grid', gap: 8, padding: 12, border: '1px solid var(--border)', borderRadius: 12, background: 'var(--card)' }}>
              <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em' }}>Plan Name</div>
              <div style={{ color: 'var(--text)', fontWeight: 550, wordBreak: 'break-word', minWidth: 0 }}>
                {detail.plan_name || 'Untitled Policy'}
              </div>
              <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em', marginTop: 4 }}>Policy Number</div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ color: 'var(--text)', fontWeight: 650, fontVariantNumeric: 'tabular-nums', letterSpacing: '.02em', wordBreak: 'break-word', minWidth: 0 }}>
                  {detail.policy_number || '—'}
                </div>
                {detail.policy_number && (
                  <IconButton
                    label="Copy policy number"
                    onClick={() => void copyToClipboard(detail.policy_number).then(ok =>
                      toast.show(ok ? 'Policy number copied' : "Couldn't copy — the browser blocked the clipboard", ok ? 'ok' : 'error'),
                    )}
                  >
                    <Copy size={15} />
                  </IconButton>
                )}
              </div>
            </div>
            {app && (
              <LinkSection title="Login" count={1} showCount={false}>
                <LinkRow
                  testId="policy-login-app"
                  icon={app.logo ? <img src={app.logo} alt="" /> : <AppWindow size={18} />}
                  title={`Login: ${app.app_name || 'App'}`}
                  sub="Username and password are saved with the app"
                  onClick={() => openItem('app', app.app_uuid)}
                />
              </LinkSection>
            )}
            {/* This policy's own premiums. Ones recorded here can be edited;
                FinTracker ones belong to their transaction. */}
            <div className="vault-links" style={{ display: 'grid', gap: 6 }} data-testid="policy-premiums">
              <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em', padding: '0 2px' }}>
                Premiums paid <span style={{ fontWeight: 550 }}>· {history.length}</span>
              </div>
              {history.length === 0 ? (
                <div className="vault-empty" style={{ padding: 10 }}>None recorded yet.</div>
              ) : (
                <div style={{ display: 'grid', border: '1px solid var(--border)', borderRadius: 12, background: 'var(--card)', overflow: 'hidden' }}>
                  {history.map(r => {
                    const body = (
                      <>
                        <span className="vault-link-row-body">
                          <span className="vault-link-row-title">{INR(r.amount || 0)} · {fmtDate(r.date)}</span>
                          <span className="vault-link-row-sub">{r.mirrored ? 'From FinTracker — edit it there' : r.note || 'Recorded here · tap to edit'}</span>
                        </span>
                      </>
                    )
                    return r.mirrored ? (
                      <div key={r.id} className="vault-link-row" style={{ cursor: 'default' }} data-testid={`premium-${r.id}`}>{body}</div>
                    ) : (
                      <button key={r.id} type="button" className="vault-link-row" onClick={() => startEditPremium(r)} data-testid={`premium-${r.id}`} aria-label={`Edit premium ${INR(r.amount || 0)} on ${fmtDate(r.date)}`}>
                        {body}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
              {detailRows.map(([label, value]) => {
                return (
                  <div key={label} style={{ display: 'grid', gap: 8, alignContent: 'start', padding: 12, border: '1px solid var(--border)', borderRadius: 12, background: 'var(--card)' }}>
                    <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em' }}>{label}</div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <div style={{ color: 'var(--text)', fontWeight: 550, wordBreak: 'break-word', minWidth: 0 }}>{value}</div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </ModalShell>
        )
      })()}

      {premiumMode && (
        <ModalShell
          title={premiumMode === 'edit' ? 'Edit premium' : premiumForm.policy_id ? `Record premium · ${policyName.get(premiumForm.policy_id) || 'Policy'}` : 'Record premium'}
          onClose={() => { setPremiumMode(null); setError('') }}
          error={error}
          footer={
            <ModalActions
              secondaryLabel="Cancel"
              primaryLabel="Save"
              onSecondary={() => { setPremiumMode(null); setError('') }}
              onPrimary={savePremium}
              disabled={saving}
              leading={premiumMode === 'edit' ? (
                <button
                  type="button"
                  className="ui-kit-btn ui-kit-btn--solid btn-red"
                  disabled={saving}
                  onClick={() => {
                    const row = premiums.find(r => r.id === premiumForm.id)
                    if (row) setRemoveTarget(row)
                  }}
                >
                  Remove
                </button>
              ) : null}
            />
          }
        >
          <form noValidate onSubmit={(e: FormEvent) => { e.preventDefault(); void savePremium() }} style={{ display: 'grid', gap: 12 }}>
            <FormField label="Policy">
              <select
                className="form-inp"
                value={premiumForm.policy_id}
                disabled={premiumMode === 'edit'}
                onChange={e => {
                  const policy = rows.find(r => r.id === e.target.value)
                  setPremiumForm(f => ({
                    ...f,
                    policy_id: e.target.value,
                    amount: f.amount || (policy?.premium_amount ? String(policy.premium_amount) : ''),
                  }))
                }}
              >
                <option value="">Select policy</option>
                {rows.map(r => (
                  <option key={r.id} value={r.id}>{r.plan_name || r.insurer || 'Policy'}</option>
                ))}
              </select>
            </FormField>
            <FormField label="Date">
              <input className="form-inp" type="date" value={premiumForm.date} onChange={e => setPremiumForm(f => ({ ...f, date: e.target.value }))} />
            </FormField>
            <FormField label="Amount">
              <input className="form-inp" inputMode="decimal" value={premiumForm.amount} onChange={e => setPremiumForm(f => ({ ...f, amount: e.target.value }))} />
            </FormField>
            <FormField label="Note">
              <input className="form-inp" value={premiumForm.note} onChange={e => setPremiumForm(f => ({ ...f, note: e.target.value }))} />
            </FormField>
            <div style={{ fontSize: 11, color: 'var(--muted)' }}>
              Recording a premium here is for money that did not go through FinTracker. If you paid
              it from an account you track, add it as a transaction there and link it to this policy
              instead — that keeps it one fact rather than two.
            </div>
          </form>
        </ModalShell>
      )}

      <ConfirmDialog
        open={Boolean(removeTarget)}
        title={removeTarget?.mirrored ? 'Unlink from FinTracker?' : 'Remove this premium?'}
        description={
          removeTarget?.mirrored
            ? 'This premium came from a FinTracker transaction. Unlinking removes it from this policy\'s premiums; the transaction itself stays in FinTracker, no longer linked to the policy.'
            : `Remove the ${removeTarget ? INR(removeTarget.amount || 0) : ''} premium recorded on ${removeTarget ? fmtDate(removeTarget.date) : ''}? This cannot be undone.`
        }
        confirmText={removeTarget?.mirrored ? 'Unlink' : 'Remove'}
        busy={saving}
        onConfirm={() => (removeTarget ? removePremium(removeTarget) : undefined)}
        onCancel={() => setRemoveTarget(null)}
      />

      {toast.node}

    </div>
  )
}
