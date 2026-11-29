import { useState, useEffect, useLayoutEffect, useCallback, useMemo, memo } from 'react'
import { localIsoDate } from '@fintracker-vault/utils'
import { useRouter } from 'next/router'
import { Search, LayoutDashboard, Handshake, ArrowDownLeft, BarChart3, Shield, User, ArrowUpRight, Plus, X } from 'lucide-react'
import { api, RawLendingRow } from '../api'
import { isMirroredRow, MIRRORED_ROW_NOTE } from '../lib/mirroredRows'
import { LENDING_SHEET_SLUG_VIJAYA, normalizeLendingSheetSlug } from '../lib/lendingSheetSlug'
import { useFormatMoney, useMoneyFormatting } from '../hooks/useFormatMoney'
import { SheetBackdrop, OptionCombobox, FormField, HoldingCard, KpiCard, KpiGrid, LoadingState, SearchField, SectionBlock, SectionChip } from '../ui'

type LendType = 'LEND' | 'RECEIVED'
type LendTab = 'dashboard' | 'lended' | 'received'

interface LendingProps {
  /** @deprecated Prefer URL `?sheet=`; kept for tests */
  sheetSlug?: string
  onTabChange?: (tab: 'dashboard' | 'lended' | 'received') => void
}

interface LendingEntry {
  id: string
  date: string
  name: string
  amount: number
  type: LendType
  description: string
}

interface FormState {
  type: LendType
  name: string
  amount: string
  date: string
  description: string
}

interface PersonDetails {
  name: string
  totalLent: number
  totalRepaid: number
  outstanding: number
}

function todayISO() { return localIsoDate() }
function toDateInput(dateStr: string): string {
  const clean = String(dateStr ?? '').trim()
  if (!clean) return todayISO()
  const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (match) return `${match[1]}-${match[2]}-${match[3]}`
  const parsed = new Date(clean)
  if (!isNaN(parsed.getTime())) {
    const y = String(parsed.getFullYear()).padStart(4, '0')
    const m = String(parsed.getMonth() + 1).padStart(2, '0')
    const d = String(parsed.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return todayISO()
}
function emptyForm(): FormState { return { type: 'LEND', name: '', amount: '', date: todayISO(), description: '' } }

function parseRow(raw: RawLendingRow): LendingEntry | null {
  let type = String(raw.type ?? '').trim().toUpperCase()
  if (type !== 'LEND' && type !== 'REPAY' && type !== 'RECEIVED') return null
  // Map backend REPAY to frontend RECEIVED
  if (type === 'REPAY') type = 'RECEIVED'
  const amount = parseFloat(String(raw.amount))
  if (isNaN(amount)) return null
  return {
    id: raw.id,
    date: String(raw.date ?? '').trim(),
    name: String(raw.name ?? '').trim(),
    amount,
    type: type as LendType,
    description: String(raw.description ?? '').trim(),
  }
}

function aggregateByPerson(entries: LendingEntry[]): PersonDetails[] {
  const grouped = new Map<string, { lend: number; repay: number }>()

  entries.forEach(e => {
    const existing = grouped.get(e.name) || { lend: 0, repay: 0 }
    if (e.type === 'LEND') existing.lend += e.amount
    else existing.repay += e.amount
    grouped.set(e.name, existing)
  })

  return Array.from(grouped.entries())
    .map(([name, { lend, repay }]) => ({
      name,
      totalLent: lend,
      totalRepaid: repay,
      outstanding: lend - repay,
    }))
    .sort((a, b) => Math.abs(b.outstanding) - Math.abs(a.outstanding))
}

interface PersonCardProps {
  person: PersonDetails
  onClick: () => void
}

const PersonCard = memo(function PersonCard({ person, onClick }: PersonCardProps) {
  const fmt = useFormatMoney()
  const tone = person.outstanding > 0 ? 'red' : person.outstanding < 0 ? 'green' : 'navy'
  return (
    <HoldingCard
      title={person.name}
      leftLabel="Lent"
      leftValue={fmt(person.totalLent)}
      rightLabel="Received"
      rightValue={fmt(person.totalRepaid)}
      centerLabel="Status"
      centerValue={person.outstanding > 0 ? 'GIVEN' : person.outstanding < 0 ? 'CLEAR' : 'SETTLED'}
      pnlLabel="Outstanding"
      pnlValue={fmt(Math.abs(person.outstanding))}
      accentTone={tone}
      icon={person.outstanding > 0 ? <ArrowUpRight size={14} /> : person.outstanding < 0 ? <ArrowDownLeft size={14} /> : <Shield size={14} />}
      iconPosition="right"
      iconBackground
      className="stock-entry-card"
      onClick={onClick}
    />
  )
})

const EntryCard = memo(function EntryCard({
  entry,
  label,
  useDescriptionAsTitle = false,
  onClick,
}: {
  entry: LendingEntry
  label: 'Given' | 'Received'
  useDescriptionAsTitle?: boolean
  onClick: () => void
}) {
  const fmt = useFormatMoney()
  const title = useDescriptionAsTitle ? (entry.description || entry.name) : entry.name
  const tone = label === 'Given' ? 'red' : 'green'
  return (
    <HoldingCard
      title={title}
      subtitle={useDescriptionAsTitle ? undefined : entry.description}
      compactTitle={useDescriptionAsTitle}
      leftLabel="Amount"
      leftValue={fmt(entry.amount)}
      centerLabel=" "
      centerValue=" "
      rightLabel="Date"
      rightValue={entry.date}
      accentTone={tone}
      icon={label === 'Given' ? <ArrowUpRight size={14} /> : <ArrowDownLeft size={14} />}
      iconPosition="right"
      iconBackground
      className="stock-entry-card"
      onClick={onClick}
    />
  )
})

export default function Lending({ sheetSlug: sheetSlugProp, onTabChange }: LendingProps) {
  const { format: fmt, currency, zeroPlaceholder } = useMoneyFormatting()
  const router = useRouter()
  const sheetQ = router.isReady ? router.query.sheet : undefined
  const sheetFromQuery =
    typeof sheetQ === 'string' ? sheetQ : Array.isArray(sheetQ) ? sheetQ[0] : undefined
  const safeSheetSlug = normalizeLendingSheetSlug(sheetFromQuery ?? sheetSlugProp)
  const [entries, setEntries] = useState<LendingEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  /** Modal-scoped: the page-level `error` renders behind an open modal. */
  const [formError, setFormError] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [editEntry, setEditEntry] = useState<LendingEntry | null>(null)
  const [form, setForm] = useState<FormState>(emptyForm())
  const [saving, setSaving] = useState(false)
  const [delConfirm, setDelConfirm] = useState(false)
  const [activeTab, setActiveTab] = useState<LendTab>('dashboard')
  const [search, setSearch] = useState('')
  const [personModalOpen, setPersonModalOpen] = useState(false)
  const [personModalName, setPersonModalName] = useState<string | null>(null)

  const loadData = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const rows = await api.getLending(safeSheetSlug)
      setEntries(rows.map(parseRow).filter((e): e is LendingEntry => e !== null))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load')
    } finally {
      setLoading(false)
    }
  }, [safeSheetSlug])

  useLayoutEffect(() => {
    setEntries([])
    setSearch('')
    setError('')
    setModalOpen(false)
    setEditEntry(null)
    setForm(emptyForm())
    setDelConfirm(false)
    setSaving(false)
    setPersonModalOpen(false)
    setPersonModalName(null)
    setActiveTab('dashboard')
  }, [safeSheetSlug])

  useEffect(() => { loadData() }, [loadData])

  useEffect(() => { onTabChange?.(activeTab) }, [activeTab, onTabChange])

  // Memoize aggregated data to prevent unnecessary recalculations
  const people = useMemo(() => aggregateByPerson(entries), [entries])
  /** The Vijaya Amma book is one person's ledger: no new people are added to it. */
  const isSinglePersonBook = safeSheetSlug === LENDING_SHEET_SLUG_VIJAYA
  const totalPeople = people.length

  const totalLent = useMemo(() =>
    entries.filter(e => e.type === 'LEND').reduce((s, e) => s + e.amount, 0),
    [entries]
  )

  const totalRepaid = useMemo(() =>
    entries.filter(e => e.type === 'RECEIVED').reduce((s, e) => s + e.amount, 0),
    [entries]
  )

  function set(k: keyof FormState, v: string) {
    setForm(f => ({ ...f, [k]: v }))
  }

  function openAdd() {
    setEditEntry(null)
    // A book that belongs to one person (Vijaya Amma) starts with that name.
    const onlyPerson = isSinglePersonBook && people.length === 1 ? people[0].name : ''
    setForm({ ...emptyForm(), name: onlyPerson })
    setDelConfirm(false)
    setFormError('')
    setModalOpen(true)
  }

  /**
   * From a person's sheet: a new entry for them, already pointed the right way.
   * "Record repayment" also carries what is still outstanding — the usual case
   * is that they paid it all back; a part payment is one edit of the amount.
   */
  function openForPerson(person: PersonDetails, type: LendType) {
    setEditEntry(null)
    setForm({
      ...emptyForm(),
      type,
      name: person.name,
      amount: type === 'RECEIVED' && person.outstanding > 0 ? String(person.outstanding) : '',
    })
    setDelConfirm(false)
    setFormError('')
    setPersonModalOpen(false)
    setModalOpen(true)
  }

  function openEdit(e: LendingEntry) {
    setEditEntry(e)
    setForm({ type: e.type, name: e.name, amount: String(e.amount), date: toDateInput(e.date), description: e.description })
    setDelConfirm(false)
    setFormError('')
    setModalOpen(true)
  }

  /** The open entry came from a transaction: the register owns every field. */
  const editIsMirrored = Boolean(editEntry && isMirroredRow(editEntry.id))

  function closeModal() {
    setModalOpen(false)
    setEditEntry(null)
    setForm(emptyForm())
    setDelConfirm(false)
    setFormError('')
    setSaving(false)
  }

  async function save() {
    // These used to `return` silently, so the Add button simply did nothing and
    // gave no reason. The server enforces the same two rules.
    if (!form.name.trim()) { setFormError('Enter a person name.'); return }
    const amount = parseFloat(form.amount)
    if (!Number.isFinite(amount) || amount <= 0) {
      setFormError('Enter an amount greater than 0.')
      return
    }
    setFormError('')
    setSaving(true)
    // Convert RECEIVED back to REPAY for API
    const apiType = form.type === 'RECEIVED' ? 'REPAY' : form.type
    const p = { date: form.date, name: form.name.trim(), amount, type: apiType, description: form.description.trim() }
    try {
      if (editEntry) await api.updateLending({ ...p, id: editEntry.id }, safeSheetSlug)
      else await api.addLending(p, safeSheetSlug)
      api.invalidateCache({ action: 'getEntries', params: { module: 'lending', sheetName: safeSheetSlug } })
      setModalOpen(false)
      await loadData()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  async function del() {
    if (!delConfirm) { setDelConfirm(true); return }
    if (!editEntry) return
    setSaving(true)
    const deletingId = editEntry.id
    try {
      await api.deleteLending(deletingId, safeSheetSlug)
      setEntries(prev => prev.filter(entry => entry.id !== deletingId))
      api.invalidateCache({ action: 'getEntries', params: { module: 'lending', sheetName: safeSheetSlug } })
      setModalOpen(false)
      await loadData()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Delete failed')
      setDelConfirm(false)
    } finally {
      setSaving(false)
    }
  }

  const outstanding = totalLent - totalRepaid

  // Filter people based on search
  const searchQuery = search.trim().toLowerCase()
  const filteredPeople = useMemo(() => {
    return people.filter(p => p.name.toLowerCase().includes(searchQuery))
  }, [people, searchQuery])

  // Flat transaction lists for lended/received tabs
  const lendedEntries = useMemo(() =>
    entries.filter(e => e.type === 'LEND')
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
    [entries]
  )

  const receivedEntries = useMemo(() =>
    entries.filter(e => e.type === 'RECEIVED')
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
    [entries]
  )

  const filteredLendedEntries = useMemo(() => {
    return lendedEntries.filter(e => !searchQuery || e.name.toLowerCase().includes(searchQuery) || e.description.toLowerCase().includes(searchQuery))
  }, [lendedEntries, searchQuery])

  const filteredReceivedEntries = useMemo(() => {
    return receivedEntries.filter(e => !searchQuery || e.name.toLowerCase().includes(searchQuery) || e.description.toLowerCase().includes(searchQuery))
  }, [receivedEntries, searchQuery])

  // Get person details for the bottom sheet
  const personDetails = personModalName ? people.find(p => p.name === personModalName) : null
  const personModalEntries = useMemo(() => {
    if (!personModalName) return []
    return entries.filter(e => e.name === personModalName).sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
  }, [entries, personModalName])

  const shouldUseDescriptionAsTitle = (entry: LendingEntry) =>
    safeSheetSlug === LENDING_SHEET_SLUG_VIJAYA ||
    !entry.name.trim() ||
    entry.name.trim().toLowerCase() === 'vijaya amma'


  return (
    <div className="ui-kit-page-shell">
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
          className={`bottom-nav-item${activeTab === 'lended' ? ' active' : ''}`}
          onClick={() => setActiveTab('lended')}
        >
          <span className="bottom-nav-icon"><Handshake size={19} /></span>
          <span>Given</span>
        </button>
        <button
          type="button"
          className={`bottom-nav-item${activeTab === 'received' ? ' active' : ''}`}
          onClick={() => setActiveTab('received')}
        >
          <span className="bottom-nav-icon"><ArrowDownLeft size={19} /></span>
          <span>Received</span>
        </button>
      </nav>

      <div className="pg">
        {activeTab === 'dashboard' ? (
          <>
            <SectionBlock title="Metrics" icon={<BarChart3 size={14} />}>
              <KpiGrid>
                <KpiCard label="Given" value={fmt(totalLent)} tone="navy" icon={<ArrowUpRight size={14} />} />
                <KpiCard label="Received" value={fmt(totalRepaid)} tone="green" icon={<ArrowDownLeft size={14} />} />
                <KpiCard label="Outstanding" value={fmt(Math.abs(outstanding))} tone="amber" icon={<Shield size={14} />} />
                <KpiCard label="People" value={totalPeople} tone="muted" icon={<User size={14} />} />
              </KpiGrid>
            </SectionBlock>

            <SectionBlock title="People" icon={<Handshake size={14} />} right={<SectionChip>{filteredPeople.length}</SectionChip>}>
              <div className="ui-stack">
                <SearchField
                  value={search}
                  placeholder="Search people..."
                  onChange={setSearch}
                  onClear={() => setSearch('')}
                  prefix={<Search size={15} />}
                />
                {loading ? (
                  <LoadingState variant="section" />
                ) : error ? (
                  <p style={{ color: '#EF4444', fontSize: 13, padding: '0.5rem 0' }}>⚠ {error}</p>
                ) : filteredPeople.length === 0 ? (
                  <p style={{ color: 'var(--muted)', padding: '0.5rem 0', fontSize: 14 }}>
                    {search ? 'No matches found.' : 'No data to display.'}
                  </p>
                ) : (
                  <div style={{ display: 'grid', rowGap: 8, columnGap: 0 }}>
                    {filteredPeople.map(person => (
                      <PersonCard
                        key={person.name}
                        person={person}
                        onClick={() => {
                          setPersonModalName(person.name)
                          setPersonModalOpen(true)
                        }}
                      />
                    ))}
                  </div>
                )}
              </div>
            </SectionBlock>
          </>
        ) : (
          <>
            <SectionBlock
              title="Entries"
              icon={<Search size={14} />}
              right={<SectionChip>{activeTab === 'lended' ? filteredLendedEntries.length : filteredReceivedEntries.length}</SectionChip>}
            >
              <SearchField
                value={search}
                placeholder="Search people..."
                onChange={setSearch}
                onClear={() => setSearch('')}
                prefix={<Search size={15} />}
              />
              <div style={{ height: 8 }} />
              {loading ? (
                <LoadingState variant="section" />
              ) : error ? (
                <p style={{ color: '#EF4444', fontSize: 13, padding: '0.5rem 0' }}>⚠ {error}</p>
              ) : activeTab === 'lended' ? (
                filteredLendedEntries.length === 0 ? (
                  <p style={{ color: 'var(--muted)', padding: '0.5rem 0', fontSize: 14 }}>No transactions yet.</p>
                ) : (
                  <div style={{ display: 'grid', rowGap: 8, columnGap: 0 }}>
                    {filteredLendedEntries.map(e => (
                      <EntryCard
                        key={e.id}
                        entry={e}
                        label="Given"
                        useDescriptionAsTitle={shouldUseDescriptionAsTitle(e)}
                        onClick={() => openEdit(e)}
                      />
                    ))}
                  </div>
                )
              ) : (
                filteredReceivedEntries.length === 0 ? (
                  <p style={{ color: 'var(--muted)', padding: '0.5rem 0', fontSize: 14 }}>No transactions yet.</p>
                ) : (
                  <div style={{ display: 'grid', rowGap: 8, columnGap: 0 }}>
                    {filteredReceivedEntries.map(e => (
                      <EntryCard
                        key={e.id}
                        entry={e}
                        label="Received"
                        useDescriptionAsTitle={shouldUseDescriptionAsTitle(e)}
                        onClick={() => openEdit(e)}
                      />
                    ))}
                  </div>
                )
              )}
            </SectionBlock>
          </>
        )}
      </div>

      {modalOpen && (
        <SheetBackdrop onClose={closeModal}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="modal-hd modal-hd--blue">
              <span className="modal-title">{editEntry ? 'Edit Entry' : 'Add Entry'}</span>
              <button type="button" className="modal-close" aria-label="Close" onClick={closeModal}><X size={18} /></button>
            </div>
            <div className="modal-body">
              <div className="ui-stack">
                {editIsMirrored && (
                  <p className="ui-kit-callout ui-tone-amber" role="note">
                    {MIRRORED_ROW_NOTE}
                  </p>
                )}
                <FormField label="Type">
                  <select className="form-sel" disabled={editIsMirrored} value={form.type} onChange={e => set('type', e.target.value as LendType)}>
                    <option value="LEND">Given</option>
                    <option value="RECEIVED">Received</option>
                  </select>
                </FormField>
                <FormField label={form.type === 'RECEIVED' ? 'From Person' : 'To Person'}>
                  {editIsMirrored ? (
                    <input className="form-inp" disabled value={form.name} readOnly />
                  ) : (
                    // A free-text box forked a balance on every typo — the same
                    // person became two, each with half the money. This offers
                    // everyone already in the book first (case-insensitively), and
                    // still accepts a name that genuinely is new, for money given
                    // or received.
                    <OptionCombobox
                      value={form.name}
                      options={people.map(p => p.name)}
                      onChange={v => set('name', v)}
                      allowNew={!isSinglePersonBook}
                      ariaLabel={form.type === 'RECEIVED' ? 'From person' : 'To person'}
                      placeholder={isSinglePersonBook ? 'Tap to choose' : 'Search or type a new name'}
                      newLabel={n => `Add "${n}" as a new person`}
                    />
                  )}
                </FormField>
                <FormField label={`Amount (${currency})`}>
                  <input className="form-inp" disabled={editIsMirrored} type="number" min="0" step="1" placeholder={zeroPlaceholder} value={form.amount} onChange={e => set('amount', e.target.value)} />
                </FormField>
                <FormField label="Date">
                  <input className="form-inp" disabled={editIsMirrored} type="date" value={form.date} onChange={e => set('date', e.target.value)} />
                </FormField>
                <FormField label="Description">
                  <input className="form-inp" disabled={editIsMirrored} type="text" placeholder="Optional" value={form.description} onChange={e => set('description', e.target.value)} />
                </FormField>
                {formError && (
                  <p className="ui-kit-callout ui-tone-red" role="alert">{formError}</p>
                )}
              </div>
            </div>
            <div className="modal-foot">
              {editEntry && (
                <button type="button" className="btn btn-sm btn-red" onClick={del} disabled={saving}>
                  {delConfirm ? 'Confirm delete?' : 'Delete'}
                </button>
              )}
              <div className="modal-foot-l" />
              <button type="button" className="btn btn-sm btn-cancel" onClick={closeModal} disabled={saving}>
                {editIsMirrored ? 'Close' : 'Cancel'}
              </button>
              {/* Nothing here to save: the transaction owns every field. Delete
                  stays live — it unlinks the pair and keeps the transaction. */}
              {!editIsMirrored && (
                <button type="button" className="btn btn-sm btn-green" onClick={save} disabled={saving}>
                  {saving ? 'Saving...' : editEntry ? 'Save' : 'Add'}
                </button>
              )}
            </div>
          </div>
        </SheetBackdrop>
      )}

      {personModalOpen && personModalName && personDetails && (
        <SheetBackdrop onClose={() => setPersonModalOpen(false)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="modal-hd modal-hd--blue">
              <span className="modal-title">{personModalName}</span>
              <button type="button" className="modal-close" aria-label="Close" onClick={() => setPersonModalOpen(false)}><X size={18} /></button>
            </div>
            <div className="modal-body">
              <div className="ui-stack">
                {/* Which way the balance runs is the whole point of the sheet:
                    "Outstanding ₹5,000" alone did not say who owes whom. */}
                <div
                  className={`lend-dir ${personDetails.outstanding > 0 ? 'lend-dir--in' : personDetails.outstanding < 0 ? 'lend-dir--out' : 'lend-dir--even'}`}
                  data-testid="lend-direction"
                >
                  {personDetails.outstanding > 0
                    ? `Owes you ${fmt(personDetails.outstanding)}`
                    : personDetails.outstanding < 0
                      ? `You owe ${fmt(-personDetails.outstanding)}`
                      : 'Settled'}
                </div>
                <KpiGrid>
                  <KpiCard label="Lent" value={fmt(personDetails.totalLent)} tone="red" icon={<Handshake size={14} />} />
                  <KpiCard label="Received" value={fmt(personDetails.totalRepaid)} tone="green" icon={<ArrowDownLeft size={14} />} />
                  <KpiCard
                    label={personDetails.outstanding < 0 ? 'You owe' : 'Owes you'}
                    value={fmt(Math.abs(personDetails.outstanding))}
                    tone={personDetails.outstanding > 0 ? 'green' : personDetails.outstanding < 0 ? 'red' : 'muted'}
                    icon={<Shield size={14} />}
                  />
                </KpiGrid>
                <div className="lend-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-green"
                    onClick={() => openForPerson(personDetails, 'RECEIVED')}
                  >
                    Record repayment
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-cancel"
                    onClick={() => openForPerson(personDetails, 'LEND')}
                  >
                    Lend more
                  </button>
                </div>
                {personModalEntries.length === 0 ? (
                  <p style={{ color: 'var(--muted)', padding: '0.5rem 0', fontSize: 14, textAlign: 'center' }}>
                    No entries for this person.
                  </p>
                ) : (
                  <div style={{ display: 'grid', rowGap: 8, columnGap: 0 }}>
                    {personModalEntries.map(e => (
                      <EntryCard
                        key={e.id}
                        entry={e}
                        label={e.type === 'LEND' ? 'Given' : 'Received'}
                        useDescriptionAsTitle={shouldUseDescriptionAsTitle(e)}
                        onClick={() => {
                          openEdit(e)
                          setPersonModalOpen(false)
                        }}
                      />
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </SheetBackdrop>
      )}

      {/* The shared FAB: same size, colour and safe-area offset as Monthly's. */}
      {!modalOpen && !personModalOpen && (
        <div className="fab-stack">
          <button type="button" className="fab" onClick={openAdd} aria-label="Add lending entry" title="Add entry">
            <Plus size={24} />
          </button>
        </div>
      )}
    </div>
  )
}
