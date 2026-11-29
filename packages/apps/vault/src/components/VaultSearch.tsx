import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { AppWindow, FileText, Landmark, Search, Shield, User } from 'lucide-react'
import { ModalShell, SearchField } from '../ui'
import { maskTail } from '../utils'
import { expiryInfo, LinkRow, LinkSection, useOpenVaultItem, useVaultIndex, type VaultIndex, type VaultKind } from './vaultLinks'

type Hit = { kind: VaultKind; id: string; title: string; sub: string }

const GROUPS: Array<{ kind: VaultKind; title: string; icon: ReactNode }> = [
  { kind: 'bank', title: 'Bank accounts', icon: <Landmark size={18} /> },
  { kind: 'app', title: 'Apps', icon: <AppWindow size={18} /> },
  { kind: 'policy', title: 'Insurance', icon: <Shield size={18} /> },
  { kind: 'document', title: 'Documents', icon: <FileText size={18} /> },
  { kind: 'person', title: 'Persons', icon: <User size={18} /> },
]

/**
 * What each record is found by. Names and labels only: never a password,
 * MPIN, account number, CIF, document number or internal id.
 */
export function vaultSearch(index: VaultIndex, query: string): Hit[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const match = (...fields: Array<string | undefined | null>) => {
    const text = fields.filter(Boolean).join(' ').toLowerCase()
    return words.every(w => text.includes(w))
  }
  const personName = new Map(index.persons.map(p => [p.person_uuid, p.name || '']))
  const appName = new Map(index.apps.map(a => [a.app_uuid, a.app_name || '']))
  const hits: Hit[] = []

  for (const b of index.banks) {
    const login = appName.get(b.app_uuid || '') || ''
    if (match(b.bank_name, b.account_holder_name, b.ifsc, login)) {
      hits.push({
        kind: 'bank',
        id: b.id,
        title: b.bank_name || 'Bank',
        sub: [b.account_holder_name, b.account_no_last4 ? `A/c ••${b.account_no_last4}` : '', login ? `Login: ${login}` : ''].filter(Boolean).join(' · '),
      })
    }
  }
  for (const a of index.apps) {
    if (match(a.app_name, a.category, a.notes)) {
      hits.push({ kind: 'app', id: a.app_uuid, title: a.app_name || 'App', sub: [a.category, a.two_factor_enabled ? '2FA' : ''].filter(Boolean).join(' · ') })
    }
  }
  for (const p of index.policies) {
    const holder = personName.get(p.person_uuid || '') || p.policy_owner
    const covered = (p.member_uuids || []).map(u => personName.get(u) || '')
    const nominees = (p.nominee_uuids || []).map(u => personName.get(u) || '')
    if (match(p.plan_name, p.insurer, p.policy_number, holder, p.nominee_name, appName.get(p.app_uuid || ''), ...covered, ...nominees)) {
      hits.push({ kind: 'policy', id: p.id, title: p.plan_name || 'Policy', sub: [p.insurer, holder].filter(Boolean).join(' · ') })
    }
  }
  for (const d of index.documents) {
    const who = personName.get(d.person_uuid) || ''
    if (match(d.doc_type, who)) {
      hits.push({
        kind: 'document',
        id: d.doc_uuid,
        title: [d.doc_type || 'Document', who].filter(Boolean).join(' · '),
        sub: [maskTail(d.doc_number), expiryInfo(d.expiry)?.label].filter(Boolean).join(' · '),
      })
    }
  }
  for (const p of index.persons) {
    if (match(p.name, p.relation)) hits.push({ kind: 'person', id: p.person_uuid, title: p.name || 'Person', sub: p.relation || '' })
  }
  return hits
}

/** Title-bar search across the whole vault, results grouped by type; a tap opens that record's sheet. */
export function VaultSearch({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('')
  const { index, loading } = useVaultIndex(true)
  const openItem = useOpenVaultItem()
  const hits = useMemo(() => vaultSearch(index, q), [index, q])

  // Straight to typing (after the sheet has taken focus itself).
  useEffect(() => {
    const t = setTimeout(() => document.querySelector<HTMLInputElement>('.vault-search-sheet input')?.focus(), 0)
    return () => clearTimeout(t)
  }, [])

  return (
    // Typing a query is not unsaved data: Back and the backdrop just close.
    <ModalShell title="Search the vault" onClose={onClose} dirty={false} className="vault-search-sheet">
      <div style={{ display: 'grid', gap: 12 }}>
        <SearchField
          value={q}
          placeholder="Bank, app, policy, document or person"
          onChange={setQ}
          onClear={() => setQ('')}
          prefix={<Search size={14} />}
        />
        {loading && !hits.length ? <div className="ui-kit-loading">Loading…</div> : null}
        {!q.trim() ? (
          <div className="vault-empty" style={{ padding: 8 }}>Search by name: bank, holder, app, insurer, plan, document type or person.</div>
        ) : !loading && !hits.length ? (
          <div className="vault-empty" style={{ padding: 8 }} data-testid="search-none">Nothing in the vault matches “{q.trim()}”.</div>
        ) : null}
        {GROUPS.map(g => {
          const list = hits.filter(h => h.kind === g.kind)
          return (
            <LinkSection key={g.kind} title={g.title} count={list.length}>
              {list.map(h => (
                <LinkRow
                  key={`${h.kind}-${h.id}`}
                  testId={`search-${h.kind}-${h.id}`}
                  icon={g.icon}
                  title={h.title}
                  sub={h.sub}
                  onClick={() => {
                    onClose()
                    openItem(h.kind, h.id)
                  }}
                />
              ))}
            </LinkSection>
          )
        })}
      </div>
    </ModalShell>
  )
}
