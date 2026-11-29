import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import {
  Baby,
  Car,
  Copy,
  Download,
  ExternalLink,
  FileText,
  IdCard,
  Link2Off,
  Plane,
  Plus,
  Search,
  User,
  Vote,
  Wallet,
} from 'lucide-react'
import { api, type DocumentRow, type PersonRow } from '../api'
import { FormField, HoldingCard, ModalActions, ModalShell, SearchField, SectionBlock, SectionChip, Spacer, externalLinkClick, openExternal } from '../ui'
import { IconButton } from '../components/secrets'
import { DetailActions, DetailField, DetailFooter, DetailGrid, LinkRow, LinkSection, expiryInfo, fmtDay, useOpenParam, useOpenVaultItem } from '../components/vaultLinks'
import { maskTail } from '../utils'
import { copyToClipboard } from '../clipboard'
import { useVaultToast } from '../components/VaultToast'

const DOC_TYPES = ['Aadhaar', 'PAN', 'Passport', 'DL', 'Voter ID', 'Birth Certificate', 'Other'] as const

const DOC_ICON_SIZE = 16

/** Card header icon by document type (matches `DOC_TYPES` + common variants). */
function documentTypeIcon(docType: string): ReactNode {
  const key = docType.trim().toLowerCase()
  const s = DOC_ICON_SIZE
  switch (key) {
    case 'aadhaar':
      return <IdCard size={s} />
    case 'pan':
      return <Wallet size={s} />
    case 'passport':
      return <Plane size={s} />
    case 'dl':
    case 'driving license':
    case 'driver license':
      return <Car size={s} />
    case 'voter id':
      return <Vote size={s} />
    case 'birth certificate':
      return <Baby size={s} />
    default:
      return <FileText size={s} />
  }
}

type FormState = {
  doc_uuid: string
  person_uuid: string
  doc_type: string
  doc_number: string
  drive_url: string
  expiry: string
  notes: string
}

const EMPTY: FormState = {
  doc_uuid: '',
  person_uuid: '',
  doc_type: 'Other',
  doc_number: '',
  drive_url: '',
  expiry: '',
  notes: '',
}

function toForm(row: DocumentRow): FormState {
  return {
    doc_uuid: row.doc_uuid || '',
    person_uuid: row.person_uuid || '',
    doc_type: row.doc_type || 'Other',
    doc_number: row.doc_number || '',
    drive_url: row.drive_url || '',
    expiry: row.expiry || '',
    notes: row.notes || '',
  }
}

function DocumentDrivePreview({ url }: { url: string }) {
  const t = url.trim()
  if (!t) {
    return (
      <span className="vault-doc-preview-empty" aria-label="No document link">
        <Link2Off size={15} aria-hidden />
      </span>
    )
  }
  const open = (e: MouseEvent) => {
    e.stopPropagation()
    openExternal(t)
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      openExternal(t)
    }
  }
  return (
    <span
      role="link"
      tabIndex={0}
      className="vault-doc-preview-cell vault-doc-preview-cell--icon-only"
      onClick={open}
      onKeyDown={onKey}
      title={t}
      aria-label="Open document link in new tab"
    >
      <ExternalLink size={16} aria-hidden />
    </span>
  )
}

export default function VaultDocumentsPage() {
  const [persons, setPersons] = useState<PersonRow[]>([])
  const [rows, setRows] = useState<DocumentRow[]>([])
  const [filterPerson, setFilterPerson] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState<'add' | 'edit' | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY)
  const [saving, setSaving] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState(false)
  /** Read-only sheet a card opens; Edit goes on to the form. */
  const [detail, setDetail] = useState<DocumentRow | null>(null)
  const toast = useVaultToast()
  const openItem = useOpenVaultItem()

  const load = async () => {
    setLoading(true)
    setError('')
    try {
      const [p, d] = await Promise.all([api.getPersons(), api.getDocuments()])
      setPersons(p)
      setRows(d)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void load() }, [])

  useOpenParam(!loading, id => {
    const row = rows.find(r => r.doc_uuid === id)
    if (row) openDetail(row)
    return Boolean(row)
  })

  const openDetail = (row: DocumentRow) => {
    setDetail(row)
    setError('')
    setDeleteConfirm(false)
  }

  const closeDetail = () => {
    setDetail(null)
    setError('')
    setDeleteConfirm(false)
  }

  const startEdit = (row: DocumentRow) => {
    setDetail(null)
    setMode('edit')
    setForm(toForm(row))
    setError('')
    setDeleteConfirm(false)
  }

  const nameById = useMemo(() => {
    const m = new Map<string, string>()
    persons.forEach(p => m.set(p.person_uuid, p.name || p.person_uuid))
    return m
  }, [persons])

  const rowsAfterPerson = useMemo(() => {
    if (!filterPerson) return rows
    return rows.filter(r => r.person_uuid === filterPerson)
  }, [rows, filterPerson])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return rowsAfterPerson
    // Never the document number or link: ID numbers are treated as secrets.
    return rowsAfterPerson.filter(r =>
      [r.doc_type, r.notes, nameById.get(r.person_uuid)].join(' ').toLowerCase().includes(q),
    )
  }, [rowsAfterPerson, search, nameById])

  /** Documents grouped by whose they are, people in the Persons order; a document whose person is gone goes last. */
  const grouped = useMemo(() => {
    const order = new Map(persons.map((p, i) => [p.person_uuid, i]))
    const groups = new Map<string, DocumentRow[]>()
    for (const r of filtered) {
      const list = groups.get(r.person_uuid)
      if (list) list.push(r)
      else groups.set(r.person_uuid, [r])
    }
    return [...groups.entries()].sort(
      ([a], [b]) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER),
    )
  }, [filtered, persons])

  const closeForm = () => {
    setMode(null)
    setForm(EMPTY)
    setDeleteConfirm(false)
    setError('')
  }

  /** ID numbers (Aadhaar, PAN…) are treated as secrets: cleared from the clipboard after 30 s. */
  const copyDocNumber = async (text: string) => {
    const ok = await copyToClipboard(text, { secret: true })
    toast.show(ok ? 'Document number copied · clears in 30 s' : "Couldn't copy — the browser blocked the clipboard", ok ? 'ok' : 'error')
  }

  const save = async () => {
    setDeleteConfirm(false)
    if (!form.person_uuid.trim()) {
      setError('Choose whose document this is')
      return
    }
    if (form.expiry.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(form.expiry.trim())) {
      setError('Pick the expiry date from the calendar')
      return
    }
    setSaving(true)
    setError('')
    try {
      if (mode === 'edit' && form.doc_uuid) {
        await api.updateDocument({
          doc_uuid: form.doc_uuid,
          person_uuid: form.person_uuid.trim(),
          doc_type: form.doc_type,
          doc_number: form.doc_number.trim(),
          drive_url: form.drive_url.trim(),
          expiry: form.expiry.trim(),
          notes: form.notes.trim(),
        })
      } else {
        await api.addDocument({
          person_uuid: form.person_uuid.trim(),
          doc_type: form.doc_type,
          doc_number: form.doc_number.trim(),
          drive_url: form.drive_url.trim(),
          expiry: form.expiry.trim(),
          notes: form.notes.trim(),
        })
      }
      await load()
      closeForm()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  /** The open edit form's document, else the open detail sheet's. */
  const deleteTarget = mode === 'edit' ? form.doc_uuid : detail?.doc_uuid || ''

  const confirmDeleteDocument = async () => {
    if (!deleteTarget) return
    setSaving(true)
    setError('')
    try {
      await api.deleteDocument(deleteTarget)
      await load()
      closeForm()
      closeDetail()
      toast.show('Document deleted')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Delete failed')
    } finally {
      setSaving(false)
      setDeleteConfirm(false)
    }
  }

  const requestDelete = async () => {
    if (!deleteTarget) return
    if (!deleteConfirm) {
      setDeleteConfirm(true)
      return
    }
    await confirmDeleteDocument()
  }

  const deleteButton = (
    <button type="button" className="ui-kit-btn ui-kit-btn--solid btn-red" onClick={() => void requestDelete()} disabled={saving}>
      {saving ? 'Deleting…' : deleteConfirm ? 'Confirm delete?' : 'Delete'}
    </button>
  )

  return (
    <div className="ui-kit-page-shell monthly-subpage" style={{ paddingTop: 0 }}>
      <SectionBlock title="Documents" icon={<FileText size={16} />} right={<SectionChip>{rows.length}</SectionChip>}>
        <div className="ui-stack">
          <FormField label="Filter by person">
            <select className="form-inp" value={filterPerson} onChange={e => setFilterPerson(e.target.value)}>
              <option value="">All</option>
              {persons.map(p => (
                <option key={p.person_uuid} value={p.person_uuid}>{p.name}</option>
              ))}
            </select>
          </FormField>
          <SearchField value={search} placeholder="Search documents…" onChange={setSearch} onClear={() => setSearch('')} prefix={<Search size={14} />} />
          {error && !mode && <div className="settings-alert">⚠ {error}</div>}
          {loading ? (
            <div className="ui-kit-loading ui-kit-loading--page">Loading…</div>
          ) : filtered.length === 0 ? (
            <div className="vault-empty" data-testid="documents-empty">
              {rows.length === 0
                ? 'No documents yet. Add Aadhaar, PAN, passport and the rest with the plus button.'
                : filterPerson && rowsAfterPerson.length === 0
                  ? `No documents for ${nameById.get(filterPerson) || 'this person'} yet.`
                  : 'No documents match.'}
            </div>
          ) : (
            <div className="ui-stack">
              {grouped.map(([personUuid, list]) => (
                <div key={personUuid} style={{ display: 'grid', gap: 6 }} data-group={nameById.get(personUuid) || 'Unknown person'}>
                  <div className="vault-group-hd">
                    <div>{nameById.get(personUuid) || 'Unknown person'}</div>
                    <div>{list.length} {list.length === 1 ? 'document' : 'documents'}</div>
                  </div>
                  {list.map(r => {
                    const exp = expiryInfo(r.expiry)
                    return (
                      <HoldingCard
                        key={r.doc_uuid}
                        className="vault-doc-card"
                        title={r.doc_type || 'Document'}
                        subtitle={nameById.get(r.person_uuid) || 'Unknown person'}
                        icon={documentTypeIcon(r.doc_type)}
                        iconBackground
                        leftLabel="Number"
                        leftValue={maskTail(r.doc_number) || '—'}
                        rightLabel="Expiry"
                        rightValue={exp ? fmtDay(exp.iso) : 'No expiry'}
                        rightTop={<DocumentDrivePreview url={r.drive_url || ''} />}
                        chips={exp && exp.tone !== 'muted' ? <span className={`policy-chip policy-chip--${exp.tone}`}>{exp.label}</span> : undefined}
                        accentTone={exp?.tone === 'red' ? 'red' : exp?.tone === 'amber' ? 'amber' : 'navy'}
                        onClick={() => openDetail(r)}
                      />
                    )
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      </SectionBlock>

      <button
        type="button"
        className="ui-kit-btn ui-kit-btn--solid"
        onClick={() => { setMode('add'); setForm({ ...EMPTY, person_uuid: filterPerson }); setError(''); setDeleteConfirm(false) }}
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
        aria-label="Add document"
        title="Add document"
      >
        <Plus size={20} />
      </button>

      {mode && (
        <ModalShell
          title={mode === 'add' ? 'Add document' : 'Edit document'}
          onClose={closeForm}
          error={error}
          footer={
            <ModalActions
              secondaryLabel="Cancel"
              primaryLabel={mode === 'add' ? 'Add' : 'Save'}
              onSecondary={closeForm}
              onPrimary={() => void save()}
              leading={mode === 'edit' ? deleteButton : null}
              disabled={saving}
            />
          }
        >
          <form noValidate onSubmit={(e: FormEvent) => { e.preventDefault(); void save() }} style={{ display: 'grid', gap: 12 }}>
            <FormField label="Person">
              <select className="form-inp" value={form.person_uuid} onChange={e => setForm(f => ({ ...f, person_uuid: e.target.value }))}>
                <option value="">Select…</option>
                {persons.map(p => (
                  <option key={p.person_uuid} value={p.person_uuid}>{p.name}</option>
                ))}
              </select>
            </FormField>
            <FormField label="Document type">
              <select className="form-inp" value={form.doc_type} onChange={e => setForm(f => ({ ...f, doc_type: e.target.value }))}>
                {DOC_TYPES.map(t => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
            </FormField>
            <FormField label="Document number">
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  className="form-inp"
                  style={{ flex: 1 }}
                  value={form.doc_number}
                  // Aadhaar is digits; PAN, passport and licence numbers are capitals.
                  inputMode={form.doc_type === 'Aadhaar' ? 'numeric' : 'text'}
                  autoCapitalize="characters"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={e => setForm(f => ({ ...f, doc_number: e.target.value }))}
                />
                {form.doc_number.trim() ? (
                  <IconButton label="Copy document number" onClick={() => void copyDocNumber(form.doc_number.trim())}>
                    <Copy size={14} />
                  </IconButton>
                ) : null}
              </div>
            </FormField>
            <FormField label="Drive URL">
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input className="form-inp" style={{ flex: 1 }} type="url" inputMode="url" autoComplete="off" autoCapitalize="none" value={form.drive_url} onChange={e => setForm(f => ({ ...f, drive_url: e.target.value }))} placeholder="https://…" />
                {/^https?:\/\//i.test(form.drive_url.trim()) ? (
                  <a
                    href={form.drive_url.trim()}
                    download
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={externalLinkClick}
                    className="ui-kit-btn ui-kit-btn--soft"
                    style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', textDecoration: 'none', width: 44, height: 44, padding: 0 }}
                    title="Open / download"
                  >
                    <Download size={14} />
                  </a>
                ) : null}
              </div>
            </FormField>
            <FormField label="Expiry date (optional)" hint={expiryInfo(form.expiry)?.label}>
              {/* Stored as YYYY-MM-DD, the date input's own format. */}
              <input className="form-inp" type="date" value={/^\d{4}-\d{2}-\d{2}/.test(form.expiry) ? form.expiry.slice(0, 10) : ''} onChange={e => setForm(f => ({ ...f, expiry: e.target.value }))} />
            </FormField>
            <FormField label="Notes">
              <textarea className="form-inp" rows={2} value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} />
            </FormField>
            <Spacer size={4} />
          </form>
        </ModalShell>
      )}
      {detail && (() => {
        const exp = expiryInfo(detail.expiry)
        const person = persons.find(p => p.person_uuid === detail.person_uuid)
        const url = (detail.drive_url || '').trim()
        return (
          <ModalShell
            title={[detail.doc_type || 'Document', person?.name].filter(Boolean).join(' · ')}
            onClose={closeDetail}
            error={error}
            footer={<DetailFooter onClose={closeDetail} onEdit={() => startEdit(detail)} deleteButton={deleteButton} />}
          >
            <div style={{ display: 'grid', gap: 14 }}>
              {/^https?:\/\//i.test(url) ? (
                <DetailActions>
                  <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={() => openExternal(url)}>
                    <ExternalLink size={14} />
                    <span>Open document</span>
                  </button>
                </DetailActions>
              ) : null}
              <DetailGrid>
                <DetailField label="Type" value={detail.doc_type || 'Document'} />
                <DetailField label="Expiry" value={exp ? `${fmtDay(exp.iso)} · ${exp.label}` : 'No expiry'} />
                {detail.doc_number ? (
                  <DetailField
                    label="Number"
                    value={maskTail(detail.doc_number)}
                    action={<IconButton label="Copy document number" onClick={() => void copyDocNumber(detail.doc_number.trim())}><Copy size={15} /></IconButton>}
                  />
                ) : null}
                {detail.notes ? <DetailField label="Notes" value={detail.notes} wide /> : null}
              </DetailGrid>
              {person ? (
                <LinkSection title="Person" count={1} showCount={false}>
                  <LinkRow
                    testId="doc-person"
                    icon={<User size={18} />}
                    title={person.name || 'Person'}
                    sub={person.relation || 'Open their documents, policies and accounts'}
                    onClick={() => openItem('person', person.person_uuid)}
                  />
                </LinkSection>
              ) : null}
            </div>
          </ModalShell>
        )
      })()}
      {toast.node}
    </div>
  )
}
