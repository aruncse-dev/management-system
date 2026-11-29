import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Copy, ExternalLink, Globe, GraduationCap, Landmark, Layers3, Lock, Plus, Search, Shield, AppWindow } from 'lucide-react'
import { api, type AppSecretField, type RawVaultAppRow } from '../api'
import { FormField, ModalActions, ModalShell, SearchField, SectionBlock, SectionChip, Spacer, openExternal } from '../ui'
import { useVaultLock } from '../vaultLock'
import { copyToClipboard } from '../clipboard'
import { useVaultToast } from '../components/VaultToast'
import { IconButton, SecretField, SecretInput, SecretRow, secretPayload, type SecretEdit } from '../components/secrets'
import { DetailActions, DetailFooter, LinkRow, LinkSection, useOpenParam, useOpenVaultItem, useVaultIndex } from '../components/vaultLinks'

type AppFormState = {
  app_uuid: string
  app_name: string
  category: string
  logo: string
  app_link: string
  two_factor_enabled: boolean
  notes: string
}

type SecretEdits = Record<AppSecretField, SecretEdit>
const KEEP_ALL: SecretEdits = { username: { mode: 'keep' }, password: { mode: 'keep' } }
const SECRET_LABELS: Record<AppSecretField, string> = { username: 'Username', password: 'Password' }

const EMPTY_FORM: AppFormState = {
  app_uuid: '',
  app_name: '',
  category: '',
  logo: '',
  app_link: '',
  two_factor_enabled: false,
  notes: '',
}

function toForm(row: RawVaultAppRow): AppFormState {
  return {
    app_uuid: row.app_uuid || '',
    app_name: row.app_name || '',
    category: row.category || '',
    logo: row.logo || '',
    app_link: row.app_link || '',
    two_factor_enabled: !!row.two_factor_enabled,
    notes: row.notes || '',
  }
}

function normalizeBoolean(value: boolean) {
  return value ? 'Yes' : 'No'
}

/** Sentinel in the category picker: "type a new one". */
const NEW_CATEGORY = '__new__'

/** A link the browser can open: https://…, or a bare domain we can put https:// in front of. */
function linkProblem(label: string, value: string): string | null {
  const v = value.trim()
  if (!v) return null
  if (/^https?:\/\/\S+\.\S+/i.test(v)) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return null // app schemes (intent:, upi:) are fine
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(v)) return null
  return `${label} doesn't look like a web address — use one like https://example.com`
}

/** Bare domains get https:// so "Open" works. */
function normalizeLink(value: string): string {
  const v = value.trim()
  if (!v || /^[a-z][a-z0-9+.-]*:/i.test(v)) return v
  return `https://${v}`
}

function categoryIcon(category: string) {
  const c = category.trim().toLowerCase()
  if (!c) return <AppWindow size={16} />
  if (c.includes('bank') || c.includes('finance')) return <Lock size={16} />
  if (c.includes('social') || c.includes('chat') || c.includes('messaging')) return <Globe size={16} />
  if (c.includes('learn') || c.includes('school') || c.includes('education')) return <GraduationCap size={16} />
  return <Layers3 size={16} />
}

function appIcon(row: RawVaultAppRow, size = 18) {
  return row.logo ? <img src={row.logo} alt="" style={{ width: '100%', height: '100%', maxWidth: size, maxHeight: size, objectFit: 'contain', display: 'block' }} /> : categoryIcon(row.category)
}

export default function VaultAppsPage() {
  const [rows, setRows] = useState<RawVaultAppRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState<'add' | 'edit' | null>(null)
  const [form, setForm] = useState<AppFormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [editingUuid, setEditingUuid] = useState('')
  const [detail, setDetail] = useState<RawVaultAppRow | null>(null)
  const toast = useVaultToast()
  const [secretEdits, setSecretEdits] = useState<SecretEdits>(KEEP_ALL)
  const [revealed, setRevealed] = useState<Record<string, string>>({})
  const [revealBusy, setRevealBusy] = useState(false)
  const { lockEpoch, withUnlock } = useVaultLock()
  /** Values fetched for copying, kept off screen; forgotten with `revealed`. */
  const secretCache = useRef<Record<string, string>>({})
  useEffect(() => { setRevealed({}); secretCache.current = {} }, [lockEpoch])
  const [deleteUuid, setDeleteUuid] = useState('')
  const [deleteConfirm, setDeleteConfirm] = useState(false)
  /** Category picker: an existing category, or NEW_CATEGORY with `form.category` typed. */
  const [categoryPick, setCategoryPick] = useState('')
  const openItem = useOpenVaultItem()
  // Bank accounts and policies that use the open app (app_uuid on both).
  const { index } = useVaultIndex(Boolean(detail))

  const load = async () => {
    setLoading(true)
    setError('')
    try {
      const data = await api.getApps()
      setRows(data)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load apps')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void load() }, [])

  useOpenParam(!loading, id => {
    const row = rows.find(r => r.app_uuid === id)
    if (row) setDetail(row)
    return Boolean(row)
  })

  /** Categories already in use, so a new app joins a group instead of starting a typo'd one. */
  const categories = useMemo(
    () => [...new Set(rows.map(r => (r.category || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [rows],
  )

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return rows
    return rows.filter(row => [
      row.app_name,
      row.category,
      row.app_link,
      row.notes,
    ].join(' ').toLowerCase().includes(q))
  }, [rows, search])

  /**
   * Apps grouped by category.
   *
   * A flat 3-column icon grid of every app gave no way to find one by kind; the
   * `category` was stored and never shown. The server already returns these
   * alphabetically, so this only preserves that order within each group.
   */
  const groupedRows = useMemo(() => {
    const groups = new Map<string, typeof filteredRows>()
    for (const row of filteredRows) {
      const key = (row.category || '').trim() || 'Other'
      const list = groups.get(key)
      if (list) list.push(row)
      else groups.set(key, [row])
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [filteredRows])

  const startAdd = () => {
    setCategoryPick(categories.length ? '' : NEW_CATEGORY)
    setMode('add')
    setEditingUuid('')
    setForm(EMPTY_FORM)
    setSecretEdits(KEEP_ALL)
    setError('')
    setDeleteConfirm(false)
    setDeleteUuid('')
  }

  const startEdit = (row: RawVaultAppRow) => {
    const cat = (row.category || '').trim()
    setCategoryPick(cat ? cat : categories.length ? '' : NEW_CATEGORY)
    setMode('edit')
    setEditingUuid(row.app_uuid)
    setForm(toForm(row))
    setSecretEdits(KEEP_ALL)
    setError('')
    setDeleteConfirm(false)
    setDeleteUuid(row.app_uuid)
  }

  const closeForm = () => {
    setMode(null)
    setEditingUuid('')
    setForm(EMPTY_FORM)
    setSecretEdits(KEEP_ALL)
    setError('')
    setDeleteConfirm(false)
    setDeleteUuid('')
  }

  const save = async () => {
    if (!form.app_name.trim()) {
      setError('Give the app a name, e.g. "HDFC NetBanking"')
      return
    }
    if (categoryPick === NEW_CATEGORY && !form.category.trim()) {
      setError('Type the new category, or pick one from the list')
      return
    }
    const linkError = linkProblem('The app link', form.app_link) || linkProblem('The logo address', form.logo)
    if (linkError) {
      setError(linkError)
      return
    }
    setSaving(true)
    setError('')
    try {
      const payload = {
        app_uuid: form.app_uuid || undefined,
        app_name: form.app_name.trim(),
        category: form.category.trim(),
        logo: normalizeLink(form.logo),
        app_link: normalizeLink(form.app_link),
        two_factor_enabled: form.two_factor_enabled,
        notes: form.notes.trim(),
      }
      // Only changed secrets travel; untouched ones stay as stored.
      const { values, clear } = secretPayload(secretEdits)
      if (values.username !== undefined) values.username = values.username.trim()
      if (mode === 'edit') {
        await api.updateApp({ ...payload, ...values, app_uuid: editingUuid, ...(clear.length ? { clear_fields: clear } : {}) })
      } else {
        await api.addApp({ ...payload, ...values })
      }
      await load()
      closeForm()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  const confirmDelete = async (targetUuid: string) => {
    if (!targetUuid) return
    setSaving(true)
    try {
      await api.deleteApp(targetUuid)
      await load()
      if (detail?.app_uuid === targetUuid) closeDetail()
      if (mode) closeForm()
      toast.show('App deleted')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Delete failed')
    } finally {
      setSaving(false)
      setDeleteConfirm(false)
      setDeleteUuid('')
    }
  }

  const remove = async (appUuid: string) => {
    if (!appUuid) return
    if (!deleteConfirm || deleteUuid !== appUuid) {
      setDeleteUuid(appUuid)
      setDeleteConfirm(true)
      return
    }
    await confirmDelete(appUuid)
  }

  const closeDetail = () => {
    setDetail(null)
    setRevealed({})
    secretCache.current = {}
    setDeleteConfirm(false)
    setDeleteUuid('')
    setError('')
  }

  const copy = async (label: string, text: string) => {
    if (!text) return
    const ok = await copyToClipboard(text)
    toast.show(ok ? `${label} copied` : `Couldn't copy ${label} — the browser blocked the clipboard`, ok ? 'ok' : 'error')
  }

  /** Fetch one secret from the server (unlocking first if needed); `show` also puts it on screen. */
  const fetchSecret = async (row: RawVaultAppRow, field: AppSecretField, show = false): Promise<string | undefined> => {
    const key = `${row.app_uuid}:${field}`
    const known = revealed[key] ?? secretCache.current[key]
    if (known !== undefined) {
      if (show) setRevealed(prev => ({ ...prev, [key]: known }))
      return known
    }
    setRevealBusy(true)
    try {
      const out = await withUnlock(() => api.revealField('app', row.app_uuid, field))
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

  const copySecret = async (row: RawVaultAppRow, field: AppSecretField) => {
    const value = await fetchSecret(row, field)
    if (value === undefined) return
    const ok = await copyToClipboard(value, { secret: true })
    const label = SECRET_LABELS[field]
    toast.show(ok ? `${label} copied · clears in 30 s` : `Couldn't copy ${label} — the browser blocked the clipboard`, ok ? 'ok' : 'error')
  }

  return (
    <div className="ui-kit-page-shell" style={{ paddingTop: 0 }}>
      <SectionBlock
        title="Apps"
        icon={<AppWindow size={16} />}
        right={<SectionChip>{rows.length}</SectionChip>}
      >
        <div className="ui-stack">
          <SearchField
            value={search}
            placeholder="Search apps..."
            onChange={setSearch}
            onClear={() => setSearch('')}
            prefix={<Search size={14} />}
          />
          <div style={{ fontSize: 11, color: 'var(--muted)' }}>
            {filteredRows.length} visible of {rows.length} apps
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
            <div className="vault-empty">
              {rows.length === 0 ? 'No apps yet. Add one with the plus button.' : 'No apps match.'}
            </div>
          ) : (
            groupedRows.map(([category, group]) => (
            <div key={category} style={{ display: 'grid', gap: 6 }}>
              <div className="vault-group-hd">
                <div>{category}</div>
                <div>{group.length}</div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 4 }}>
            {group.map(row => (
              <div
                key={row.app_uuid}
                style={{
                  position: 'relative',
                }}
              >
                <button
                  type="button"
                  className="vault-app-tile"
                  aria-label={`${row.app_name || 'Untitled App'}${row.two_factor_enabled ? ', 2FA on' : ''}`}
                  onClick={() => setDetail(row)}
                  style={{
                    textAlign: 'left',
                    border: '1px solid rgba(var(--accent-rgb), .12)',
                    borderRadius: 18,
                    background: 'var(--card)',
                    padding: 10,
                    minHeight: 118,
                    display: 'grid',
                    alignContent: 'center',
                    justifyItems: 'center',
                    gap: 10,
                    cursor: 'pointer',
                    boxShadow: '0 10px 24px rgba(15, 23, 42, .05)',
                    transition: 'transform .15s ease, box-shadow .15s ease, border-color .15s ease',
                    width: '100%',
                    height: '100%',
                  }}
                >
                  <div style={{ display: 'grid', placeItems: 'center', gap: 6, minWidth: 0, textAlign: 'center', width: '100%' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'transparent', padding: 0, margin: 0, color: 'var(--navy)', flexShrink: 0, lineHeight: 0, width: 44, height: 44 }}>
                      {appIcon(row, 44)}
                    </span>
                    <div style={{ minWidth: 0, width: '100%', paddingInline: 4, display: 'grid', gap: 3 }}>
                      <div className="vault-app-tile-name">
                        {row.app_name || 'Untitled App'}
                      </div>
                      {/* Only what the list knows: whether a login is saved, and 2FA. Never the username itself. */}
                      <div className="vault-app-tile-hint" data-testid="app-tile-hint">
                        <span>{row.has_username || row.has_password ? 'Login saved' : 'No login'}</span>
                        {row.two_factor_enabled ? <span className="vault-badge">2FA</span> : null}
                      </div>
                    </div>
                  </div>
                </button>
              </div>
            ))}
              </div>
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
        aria-label="Add app"
        title="Add app"
      >
        <Plus size={20} />
      </button>

      {mode && (
        <ModalShell
          title={mode === 'add' ? 'Add App' : 'Edit App'}
          onClose={closeForm}
          error={error}
          footer={
            <ModalActions
              secondaryLabel="Cancel"
              primaryLabel={mode === 'add' ? 'Add' : 'Save'}
              onSecondary={closeForm}
              onPrimary={save}
              leading={mode === 'edit' ? <button type="button" className="ui-kit-btn ui-kit-btn--solid btn-red" onClick={() => void remove(editingUuid)} disabled={saving}>{saving ? 'Deleting…' : deleteConfirm && deleteUuid === editingUuid ? 'Confirm delete?' : 'Delete'}</button> : null}
              disabled={saving}
            />
          }
        >
          <form noValidate onSubmit={(e: FormEvent) => { e.preventDefault(); void save() }} style={{ display: 'grid', gap: 12 }}>
            <FormField label="App Name">
              <input className="form-inp" autoComplete="off" value={form.app_name} onChange={e => setForm(f => ({ ...f, app_name: e.target.value }))} />
            </FormField>
            <FormField label="Category">
              <select
                className="form-inp"
                value={categoryPick}
                onChange={e => {
                  const v = e.target.value
                  setCategoryPick(v)
                  setForm(f => ({ ...f, category: v === NEW_CATEGORY ? '' : v }))
                }}
              >
                <option value="">{categories.length ? 'Choose…' : 'No category'}</option>
                {categories.map(c => (
                  <option key={c} value={c}>{c}</option>
                ))}
                <option value={NEW_CATEGORY}>New category…</option>
              </select>
            </FormField>
            {categoryPick === NEW_CATEGORY && (
              <FormField label="New category">
                <input
                  className="form-inp"
                  autoComplete="off"
                  autoCapitalize="words"
                  placeholder="e.g. Banking, Shopping"
                  value={form.category}
                  onChange={e => setForm(f => ({ ...f, category: e.target.value }))}
                />
              </FormField>
            )}
            <FormField label="App link">
              <input className="form-inp" type="url" inputMode="url" autoComplete="off" autoCapitalize="none" placeholder="https://…" value={form.app_link} onChange={e => setForm(f => ({ ...f, app_link: e.target.value }))} />
            </FormField>
            <FormField label="Logo image link (optional)">
              <input className="form-inp" type="url" inputMode="url" autoComplete="off" autoCapitalize="none" placeholder="https://…/logo.png" value={form.logo} onChange={e => setForm(f => ({ ...f, logo: e.target.value }))} />
            </FormField>
            {(['username', 'password'] as const).map(field => {
              const current = rows.find(r => r.app_uuid === editingUuid)
              const isSet = mode === 'edit' && Boolean(field === 'username' ? current?.has_username : current?.has_password)
              return (
                <SecretField key={field} label={SECRET_LABELS[field]}>
                  <SecretInput
                    label={SECRET_LABELS[field]}
                    isSet={isSet}
                    edit={secretEdits[field]}
                    onChange={next => setSecretEdits(prev => ({ ...prev, [field]: next }))}
                    type={field === 'password' ? 'password' : 'text'}
                  />
                </SecretField>
              )
            })}
            <FormField label="Two-factor (OTP) login">
              <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--text)', fontWeight: 550 }}>
                <input type="checkbox" checked={form.two_factor_enabled} onChange={e => setForm(f => ({ ...f, two_factor_enabled: e.target.checked }))} />
                Enabled
              </label>
            </FormField>
            <FormField label="Notes">
              <textarea className="form-inp" rows={4} value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} />
            </FormField>
          </form>
        </ModalShell>
      )}

      {detail && (() => {
        const banks = index.banks.filter(b => b.app_uuid === detail.app_uuid)
        const policies = index.policies.filter(p => p.app_uuid === detail.app_uuid)
        return (
        <ModalShell
          title={detail.app_name || 'Untitled App'}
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
              deleteButton={<button type="button" className="ui-kit-btn ui-kit-btn--solid btn-red" onClick={() => void remove(detail.app_uuid)} disabled={saving}>{saving ? 'Deleting…' : deleteConfirm && deleteUuid === detail.app_uuid ? 'Confirm delete?' : 'Delete'}</button>}
            />
          }
        >
          <div style={{ display: 'grid', gap: 18 }}>
            {/* No link, no Open button — it used to sit there doing nothing. */}
            {detail.app_link ? (
              <DetailActions>
                <button type="button" className="ui-kit-btn ui-kit-btn--solid" onClick={() => openExternal(detail.app_link)}>
                  <ExternalLink size={14} />
                  <span>Open {detail.app_name || 'app'}</span>
                </button>
              </DetailActions>
            ) : null}
            <div style={{ display: 'grid', gap: 12 }}>
              {detail.category && <RowDetail label="Category" value={detail.category} />}
              {detail.app_link && <RowDetail label="Launch URL" value={detail.app_link} action={<IconButton label="Copy URL" onClick={() => void copy('URL', detail.app_link)}><Copy size={15} /></IconButton>} />}
              {(['username', 'password'] as const)
                .filter(field => (field === 'username' ? detail.has_username : detail.has_password))
                .map(field => (
                  <SecretRow
                    key={field}
                    label={SECRET_LABELS[field]}
                    revealed={revealed[`${detail.app_uuid}:${field}`]}
                    busy={revealBusy}
                    onReveal={() => void fetchSecret(detail, field, true)}
                    onHide={() => setRevealed(prev => {
                      const next = { ...prev }
                      delete next[`${detail.app_uuid}:${field}`]
                      return next
                    })}
                    onCopy={() => void copySecret(detail, field)}
                  />
                ))}
              <RowDetail label="Two-factor (OTP)" value={normalizeBoolean(!!detail.two_factor_enabled)} />
              {detail.notes && <RowDetail label="Notes" value={detail.notes} />}
            </div>
            <LinkSection title="Bank accounts using this login" count={banks.length}>
              {banks.map(b => (
                <LinkRow
                  key={b.id}
                  testId={`app-bank-${b.id}`}
                  icon={<Landmark size={18} />}
                  title={b.bank_name || 'Bank'}
                  sub={[b.account_holder_name, b.account_no_last4 ? `A/c ••${b.account_no_last4}` : ''].filter(Boolean).join(' · ')}
                  onClick={() => openItem('bank', b.id)}
                />
              ))}
            </LinkSection>
            <LinkSection title="Policies using this login" count={policies.length}>
              {policies.map(p => (
                <LinkRow
                  key={p.id}
                  testId={`app-policy-${p.id}`}
                  icon={<Shield size={18} />}
                  title={p.plan_name || 'Policy'}
                  sub={p.insurer || ''}
                  onClick={() => openItem('policy', p.id)}
                />
              ))}
            </LinkSection>
          </div>
        </ModalShell>
        )
      })()}

      {toast.node}
    </div>
  )
}

function RowDetail({ label, value, action }: { label: string; value: string; action?: React.ReactNode }) {
  return (
    <div style={{ display: 'grid', gap: 5, padding: '0 2px', minWidth: 0 }}>
      <div style={{ fontSize: 10, color: 'var(--muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.05em' }}>{label}</div>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)', wordBreak: 'break-word', whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 1.45, flex: 1 }}>{value}</div>
        {action}
      </div>
    </div>
  )
}
