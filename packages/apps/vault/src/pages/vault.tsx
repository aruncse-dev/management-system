import { useEffect, useMemo, useRef, useState } from 'react'
import { AppWindow, Copy, ExternalLink, Landmark, Plus, Search } from 'lucide-react'
import { api, BANK_SECRET_FIELDS, type BankSecretField, type RawBankingRow } from '../api'
import { FormField, HoldingCard, ModalActions, ModalShell, SearchField, SectionBlock, SectionChip, Spacer, openExternal } from '../ui'
import { useVaultLock } from '../vaultLock'
import { copyToClipboard } from '../clipboard'
import { useVaultToast } from '../components/VaultToast'
import { IconButton, SecretField, SecretInput, SecretRow, secretPayload, type SecretEdit } from '../components/secrets'
import { DetailActions, DetailFooter, DetailGrid, DetailField, LinkRow, LinkSection, useOpenParam, useOpenVaultItem } from '../components/vaultLinks'

type BankingFormState = {
  account_holder_name: string
  bank_name: string
  app_uuid: string
  ifsc: string
}

const EMPTY_FORM: BankingFormState = {
  account_holder_name: '',
  bank_name: '',
  app_uuid: '',
  ifsc: '',
}

/** Secrets in the form: untouched ("keep") unless the user taps Change or Remove. */
type SecretEdits = Record<BankSecretField, SecretEdit>

const KEEP_ALL: SecretEdits = {
  account_no: { mode: 'keep' },
  cif: { mode: 'keep' },
  username: { mode: 'keep' },
  password: { mode: 'keep' },
  transaction_password: { mode: 'keep' },
  profile_password: { mode: 'keep' },
  mpin: { mode: 'keep' },
}

const SECRET_LABELS: Record<BankSecretField, string> = {
  account_no: 'Account No.',
  cif: 'CIF',
  username: 'Username',
  password: 'Password',
  transaction_password: 'Transaction Password',
  profile_password: 'Profile Password',
  mpin: 'MPIN',
}

function toForm(row: RawBankingRow): BankingFormState {
  return {
    account_holder_name: row.account_holder_name || '',
    bank_name: row.bank_name || '',
    app_uuid: row.app_uuid || '',
    ifsc: row.ifsc || '',
  }
}

function hasSecret(row: RawBankingRow | null | undefined, field: BankSecretField): boolean {
  if (!row) return false
  return Boolean(row[`has_${field}` as const])
}

/** "••1234" for the card and the detail sheet; the full number needs an unlock. */
function maskedAccountNo(row: RawBankingRow): string {
  if (row.account_no_last4) return `•••• ${row.account_no_last4}`
  return row.has_account_no ? '••••' : '-'
}

/** Card subtitle: "A/c ••1234 · CIF saved" — what the list knows, never the number. */
function cardSubtitle(row: RawBankingRow): string {
  const ac = row.account_no_last4 ? `A/c ••${row.account_no_last4}` : row.has_account_no ? 'A/c saved' : 'No account no.'
  return row.has_cif ? `${ac} · CIF saved` : ac
}

function summaryText(row: RawBankingRow, accountNo: string) {
  return [
    `Account Holder Name:${row.account_holder_name || ''}`,
    `Account Number:${accountNo || ''}`,
    `Bank Name:${row.bank_name || ''}`,
    `IFSC Code:${row.ifsc || ''}`,
  ].join('\n')
}

function openBankingUrl(url: string) {
  openExternal(url)
}

export function VaultBankingPage() {
  const [rows, setRows] = useState<RawBankingRow[]>([])
  const [apps, setApps] = useState<Array<{ app_uuid: string; app_name: string; app_link?: string; logo?: string }>>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [mode, setMode] = useState<'add' | 'edit' | null>(null)
  const [detail, setDetail] = useState<RawBankingRow | null>(null)
  const [form, setForm] = useState<BankingFormState>(EMPTY_FORM)
  const [editingId, setEditingId] = useState('')
  const [saving, setSaving] = useState(false)
  const toast = useVaultToast()
  const [search, setSearch] = useState('')
  const [secretEdits, setSecretEdits] = useState<SecretEdits>(KEEP_ALL)
  /** Revealed secrets for the open detail sheet, keyed `${id}:${field}`. Forgotten on lock and on close. */
  const [revealed, setRevealed] = useState<Record<string, string>>({})
  const [revealBusy, setRevealBusy] = useState(false)
  const { lockEpoch, withUnlock } = useVaultLock()

  /** Values fetched for copying, kept off screen; forgotten with `revealed`. */
  const secretCache = useRef<Record<string, string>>({})
  useEffect(() => { setRevealed({}); secretCache.current = {} }, [lockEpoch])
  const [deleteId, setDeleteId] = useState('')
  const [deleteConfirm, setDeleteConfirm] = useState(false)
  const openItem = useOpenVaultItem()

  const load = async () => {
    setLoading(true)
    setError('')
    try {
      const [bankRows, appRows] = await Promise.all([api.getBankingEntries(), api.getApps()])
      setRows(bankRows)
      setApps(appRows.map(app => ({ app_uuid: app.app_uuid, app_name: app.app_name, app_link: app.app_link, logo: app.logo })))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load Banking Details')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  // `/vault?open=<id>` (from search, a person or an app) opens that account.
  useOpenParam(!loading, id => {
    const row = rows.find(r => r.id === id)
    if (row) setDetail(row)
    return Boolean(row)
  })

  const summary = useMemo(() => rows.length, [rows])
  const filteredRows = useMemo(() => {
    const q = search.toLowerCase().trim()
    if (!q) return rows
    return rows.filter(row => {
      const text = [
        row.account_holder_name,
        row.bank_name,
        row.account_no_last4,
        row.ifsc,
        apps.find(a => a.app_uuid === row.app_uuid)?.app_name || '',
      ].join(' ').toLowerCase()
      return text.includes(q)
    })
  }, [rows, search, apps])

  /**
   * Accounts grouped by whose they are.
   *
   * One flat list made it hard to see whose account was whose once the same
   * bank appeared under two holders. The server already returns these ordered
   * by holder then bank, so this only has to preserve that order rather than
   * re-sort.
   */
  const groupedRows = useMemo(() => {
    const groups = new Map<string, typeof filteredRows>()
    for (const row of filteredRows) {
      const key = (row.account_holder_name || '').trim() || 'Unassigned'
      const list = groups.get(key)
      if (list) list.push(row)
      else groups.set(key, [row])
    }
    return [...groups.entries()]
  }, [filteredRows])

  const startAdd = () => {
    setMode('add')
    setEditingId('')
    setForm(EMPTY_FORM)
    setSecretEdits(KEEP_ALL)
    setError('')
    setDeleteConfirm(false)
    setDeleteId('')
  }

  const startEdit = (row: RawBankingRow) => {
    setMode('edit')
    setEditingId(row.id)
    setForm(toForm(row))
    setSecretEdits(KEEP_ALL)
    setError('')
    setDeleteConfirm(false)
    setDeleteId(row.id)
  }

  const closeForm = () => {
    setMode(null)
    setEditingId('')
    setForm(EMPTY_FORM)
    setSecretEdits(KEEP_ALL)
    setError('')
    setDeleteConfirm(false)
    setDeleteId('')
  }

  const saveForm = async () => {
    if (!form.bank_name.trim()) {
      setError('Bank name is required')
      return
    }
    setSaving(true)
    setError('')
    try {
      // Only secrets the user changed are sent. A blank or untouched one is
      // left out, and the server keeps the stored value.
      const { values, clear } = secretPayload(secretEdits)
      const base = {
        account_holder_name: form.account_holder_name.trim(),
        bank_name: form.bank_name.trim(),
        app_uuid: form.app_uuid,
        ifsc: form.ifsc.trim().toUpperCase(),
        ...values,
      }
      if (mode === 'edit') {
        await api.updateBankingEntry({ id: editingId, ...base, ...(clear.length ? { clear_fields: clear } : {}) })
      } else {
        await api.addBankingEntry(base)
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
    try {
      await api.deleteBankingEntry(targetId)
      await load()
      if (detail?.id === targetId) closeDetail()
      if (mode) closeForm()
      toast.show('Entry deleted')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Delete failed')
    } finally {
      setSaving(false)
      setDeleteConfirm(false)
      setDeleteId('')
    }
  }

  const remove = async (id: string) => {
    if (!id) return
    if (!deleteConfirm || deleteId !== id) {
      setDeleteId(id)
      setDeleteConfirm(true)
      return
    }
    await confirmDelete(id)
  }

  const closeDetail = () => {
    setDetail(null)
    setRevealed({})
    secretCache.current = {}
    setDeleteConfirm(false)
    setDeleteId('')
    setError('')
  }

  /** Copy plain (non-secret) text, e.g. the IFSC. */
  const copyPlain = async (label: string, text: string) => {
    const ok = await copyToClipboard(text)
    toast.show(ok ? `${label} copied` : `Couldn't copy ${label} — the browser blocked the clipboard`, ok ? 'ok' : 'error')
  }

  /** Fetch one secret from the server, unlocking first if needed. */
  /** Fetch one secret from the server (unlocking first if needed); `show` also puts it on screen. */
  const fetchSecret = async (row: RawBankingRow, field: BankSecretField, show = false): Promise<string | undefined> => {
    const key = `${row.id}:${field}`
    const known = revealed[key] ?? secretCache.current[key]
    if (known !== undefined) {
      if (show) setRevealed(prev => ({ ...prev, [key]: known }))
      return known
    }
    setRevealBusy(true)
    try {
      const out = await withUnlock(() => api.revealField('bank', row.id, field))
      if (!out) return undefined
      secretCache.current[key] = out.value
      if (show) setRevealed(prev => ({ ...prev, [key]: out.value }))
      return out.value
    } catch (e) {
      toast.show(e instanceof Error ? e.message : 'Could not load that value', 'error')
      return undefined
    } finally {
      setRevealBusy(false)
    }
  }

  const copySecret = async (row: RawBankingRow, field: BankSecretField) => {
    const value = await fetchSecret(row, field)
    if (value === undefined) return
    const label = SECRET_LABELS[field]
    const ok = await copyToClipboard(value, { secret: true })
    toast.show(ok ? `${label} copied · clears in 30 s` : `Couldn't copy ${label} — the browser blocked the clipboard`, ok ? 'ok' : 'error')
  }

  const copySummary = async (row: RawBankingRow) => {
    const accountNo = row.has_account_no ? await fetchSecret(row, 'account_no') : ''
    if (accountNo === undefined) return
    const ok = await copyToClipboard(summaryText(row, accountNo), { secret: Boolean(accountNo) })
    toast.show(ok ? 'Bank details copied' : "Couldn't copy — the browser blocked the clipboard", ok ? 'ok' : 'error')
  }

  return (
    <div className="ui-kit-page-shell" style={{ paddingTop: 0 }}>
      <SectionBlock title="Banking" icon={<Landmark size={16} />} right={<SectionChip>{summary}</SectionChip>}>
        <div className="ui-stack">
          <SearchField
            value={search}
            placeholder="Search banking details..."
            onChange={setSearch}
            onClear={() => setSearch('')}
            prefix={<Search size={14} />}
          />
            <div style={{ fontSize: 11, color: 'var(--muted)' }}>
            {filteredRows.length} visible of {rows.length} banking entries
          </div>
        </div>
      </SectionBlock>
      <Spacer size={12} />
      {error && !mode && !detail && <div className="settings-alert">⚠ {error}</div>}
      {loading ? (
        <div className="ui-kit-loading ui-kit-loading--page">Loading…</div>
      ) : (
        <div className="ui-stack">
          {filteredRows.length === 0 ? (
            <div className="vault-empty">{rows.length === 0 ? 'No bank accounts yet. Add one with the plus button.' : 'No accounts match.'}</div>
          ) : (
            groupedRows.map(([holder, group]) => (
              <div key={holder} style={{ display: 'grid', gap: 6 }} data-group={holder}>
                <div className="vault-group-hd">
                  <div>{holder}</div>
                  <div>
                    {group.length} {group.length === 1 ? 'account' : 'accounts'}
                  </div>
                </div>
                {group.map(row => {
              const app = apps.find(item => item.app_uuid === row.app_uuid)
              return (
                <div key={row.id} style={{ display: 'grid', gap: 6 }}>
                  {/* The holder is the group header; the card is the bank. */}
                  <HoldingCard
                    title={row.bank_name || 'Bank'}
                    subtitle={cardSubtitle(row)}
                    leftLabel="IFSC"
                    leftValue={row.ifsc || '—'}
                    rightLabel={app ? 'Login' : undefined}
                    rightValue={app ? app.app_name || 'App' : undefined}
                    rightTop={app ? (
                      <button
                        type="button"
                        onClick={e => {
                          e.stopPropagation()
                          if (app.app_link) openBankingUrl(app.app_link)
                        }}
                        style={{
                          display: app.app_link ? 'inline-flex' : 'none',
                          alignItems: 'center',
                          justifyContent: 'center',
                          border: 0,
                          background: 'transparent',
                          cursor: 'pointer',
                          padding: 0,
                          width: 44,
                          height: 44,
                          margin: -10,
                        }}
                        aria-label={`Open ${app.app_name || 'linked app'}`}
                        title={`Open ${app.app_name || 'linked app'}`}
                      >
                        {app.logo ? (
                          <img src={app.logo} alt="" style={{ width: 24, height: 24, objectFit: 'contain', display: 'block' }} />
                        ) : (
                          <ExternalLink size={18} />
                        )}
                      </button>
                    ) : null}
                    accentTone="navy"
                    className="lending-entry-card"
                    onClick={() => setDetail(row)}
                  />
                </div>
              )
                })}
              </div>
            ))
          )}
        </div>
      )}

      <button
        type="button"
        className="ui-kit-btn ui-kit-btn--solid"
        onClick={startAdd}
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
        aria-label="Add entry"
        title="Add entry"
      >
        <Plus size={20} />
      </button>

      {mode && (
        <ModalShell
          title={mode === 'add' ? 'Add Banking Entry' : 'Edit Banking Entry'}
          onClose={closeForm}
          error={error}
          footer={
            <ModalActions
              secondaryLabel="Cancel"
              primaryLabel={mode === 'add' ? 'Add' : 'Save'}
              onSecondary={closeForm}
              onPrimary={saveForm}
              leading={mode === 'edit' ? <button type="button" className="ui-kit-btn ui-kit-btn--solid btn-red" onClick={() => void remove(editingId)} disabled={saving}>{saving ? 'Deleting…' : deleteConfirm && deleteId === editingId ? 'Confirm delete?' : 'Delete'}</button> : null}
              disabled={saving}
            />
          }
        >
          <div style={{ display: 'grid', gap: 12 }}>
            <FormField label="Account Holder Name"><input className="form-inp" autoComplete="off" autoCapitalize="words" value={form.account_holder_name} onChange={e => setForm(f => ({ ...f, account_holder_name: e.target.value }))} /></FormField>
            <FormField label="Bank Name"><input className="form-inp" autoComplete="off" autoCapitalize="words" value={form.bank_name} onChange={e => setForm(f => ({ ...f, bank_name: e.target.value }))} /></FormField>
            <FormField label="Login app">
              <select className="form-inp" value={form.app_uuid} onChange={e => setForm(f => ({ ...f, app_uuid: e.target.value }))}>
                <option value="">None</option>
                {apps.map(app => (
                  <option key={app.app_uuid} value={app.app_uuid}>{app.app_name}</option>
                ))}
              </select>
            </FormField>
            <FormField label="IFSC"><input className="form-inp" value={form.ifsc} autoCapitalize="characters" autoComplete="off" onChange={e => setForm(f => ({ ...f, ifsc: e.target.value }))} /></FormField>
            {BANK_SECRET_FIELDS.map(field => (
              <SecretField key={field} label={SECRET_LABELS[field]}>
                <SecretInput
                  label={SECRET_LABELS[field]}
                  isSet={mode === 'edit' && hasSecret(rows.find(r => r.id === editingId), field)}
                  edit={secretEdits[field]}
                  onChange={next => setSecretEdits(prev => ({ ...prev, [field]: next }))}
                  type={field === 'account_no' || field === 'cif' || field === 'username' ? 'text' : 'password'}
                  inputMode={field === 'account_no' || field === 'mpin' ? 'numeric' : 'text'}
                />
              </SecretField>
            ))}
          </div>
        </ModalShell>
      )}

      {detail && (() => {
        const loginApp = apps.find(a => a.app_uuid === detail.app_uuid)
        const deleteButton = <button type="button" className="ui-kit-btn ui-kit-btn--solid btn-red" onClick={() => void remove(detail.id)} disabled={saving}>{saving ? 'Deleting…' : deleteConfirm && deleteId === detail.id ? 'Confirm delete?' : 'Delete'}</button>
        return (
        <ModalShell
          title={[detail.bank_name, detail.account_holder_name].filter(Boolean).join(' · ') || 'Bank account'}
          onClose={closeDetail}
          error={error}
          footer={
            <DetailFooter
              onClose={closeDetail}
              onEdit={() => {
                const row = detail
                closeDetail()
                startEdit(row)
              }}
              deleteButton={deleteButton}
            />
          }
        >
          <div style={{ display: 'grid', gap: 12 }}>
            <DetailActions>
              <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={() => void copySummary(detail)}>
                <Copy size={14} />
                <span>Copy bank details</span>
              </button>
              {loginApp?.app_link ? (
                <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={() => openBankingUrl(loginApp.app_link || '')}>
                  <ExternalLink size={14} />
                  <span>Open {loginApp.app_name}</span>
                </button>
              ) : null}
            </DetailActions>
            {loginApp && (
              <LinkSection title="Login" count={1} showCount={false}>
                <LinkRow
                  testId="bank-login-app"
                  icon={loginApp.logo ? <img src={loginApp.logo} alt="" /> : <AppWindow size={18} />}
                  title={`Login: ${loginApp.app_name || 'App'}`}
                  sub="Username and password are saved with the app"
                  onClick={() => openItem('app', loginApp.app_uuid)}
                />
              </LinkSection>
            )}
            <DetailGrid>
              {([
                ['Account Holder Name', detail.account_holder_name],
                ['Bank Name', detail.bank_name],
              ] as Array<[string, string]>).filter(([, v]) => (v || '').trim()).map(([label, value]) => (
                <DetailField key={label} label={label} value={value} />
              ))}
              {detail.ifsc && (
                <DetailField
                  label="IFSC"
                  value={detail.ifsc}
                  action={<IconButton label="Copy IFSC" onClick={() => void copyPlain('IFSC', detail.ifsc)}><Copy size={15} /></IconButton>}
                />
              )}
              {BANK_SECRET_FIELDS.filter(field => hasSecret(detail, field)).map(field => (
                <SecretRow
                  key={field}
                  label={SECRET_LABELS[field]}
                  masked={field === 'account_no' ? maskedAccountNo(detail) : '••••••••'}
                  revealed={revealed[`${detail.id}:${field}`]}
                  busy={revealBusy}
                  onReveal={() => void fetchSecret(detail, field, true)}
                  onHide={() => setRevealed(prev => {
                    const next = { ...prev }
                    delete next[`${detail.id}:${field}`]
                    return next
                  })}
                  onCopy={() => void copySecret(detail, field)}
                />
              ))}
            </DetailGrid>
          </div>
        </ModalShell>
        )
      })()}

      {toast.node}
    </div>
  )
}

export default VaultBankingPage
