import type { ReactNode } from 'react'
import { Copy, Eye, EyeOff } from 'lucide-react'

/** Square icon button big enough to hit with a thumb (44px). */
export function IconButton({
  label,
  onClick,
  children,
  disabled,
}: {
  label: string
  onClick: () => void
  children: ReactNode
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      className="ui-kit-btn ui-kit-btn--soft ui-kit-btn-inline"
      onClick={onClick}
      disabled={disabled}
      style={{ width: 44, height: 44, padding: 0, justifyContent: 'center', flexShrink: 0 }}
      aria-label={label}
      title={label}
    >
      {children}
    </button>
  )
}

/**
 * One secret in a detail sheet: dots until revealed, with Show and Copy.
 *
 * The value is never in the list data. `onReveal` / `onCopy` go to the server
 * (which may ask for an unlock first); the page keeps the revealed value only
 * until the vault locks.
 */
export function SecretRow({
  label,
  revealed,
  masked = '••••••••',
  onReveal,
  onHide,
  onCopy,
  busy,
}: {
  label: string
  /** The value, once revealed; undefined while hidden. */
  revealed?: string
  masked?: string
  onReveal: () => void
  onHide: () => void
  onCopy: () => void
  busy?: boolean
}) {
  const shown = revealed !== undefined
  return (
    <div className="vault-secret-row" style={{ display: 'grid', gap: 8, alignContent: 'start', padding: 12, border: '1px solid var(--border)', borderRadius: 12, background: 'var(--card)' }}>
      <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.04em' }}>{label}</div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div
          data-testid={`secret-${label}`}
          style={{ color: 'var(--text)', fontWeight: 550, wordBreak: 'break-all', minWidth: 0, fontVariantNumeric: 'tabular-nums' }}
        >
          {shown ? revealed || '—' : masked}
        </div>
        <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
          <IconButton label={shown ? `Hide ${label}` : `Show ${label}`} onClick={shown ? onHide : onReveal} disabled={busy}>
            {shown ? <EyeOff size={15} /> : <Eye size={15} />}
          </IconButton>
          <IconButton label={`Copy ${label}`} onClick={onCopy} disabled={busy}>
            <Copy size={15} />
          </IconButton>
        </div>
      </div>
    </div>
  )
}

/**
 * A secret in an edit form.
 *
 * Edit forms are never pre-filled with secrets. A saved secret shows as
 * "•••• set" with Change and Remove; Change opens an empty input, and leaving
 * it empty keeps the stored value (the server ignores a blank secret). Remove
 * marks it to be cleared on save.
 */
export type SecretEdit = { mode: 'keep' } | { mode: 'change'; value: string } | { mode: 'clear' }

export function SecretInput({
  label,
  isSet,
  edit,
  onChange,
  type = 'password',
  inputMode,
}: {
  label: string
  /** A value is already stored (edit mode). */
  isSet: boolean
  edit: SecretEdit
  onChange: (next: SecretEdit) => void
  type?: 'password' | 'text'
  inputMode?: 'numeric' | 'text'
}) {
  if (isSet && edit.mode === 'keep') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 44 }}>
        <span style={{ flex: 1, fontSize: 13, color: 'var(--muted)', fontWeight: 600 }} data-testid={`secret-set-${label}`}>
          •••• set
        </span>
        <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={() => onChange({ mode: 'change', value: '' })}>
          Change
        </button>
        <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={() => onChange({ mode: 'clear' })}>
          Remove
        </button>
      </div>
    )
  }
  if (edit.mode === 'clear') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 44 }}>
        <span style={{ flex: 1, fontSize: 13, color: '#B91C1C', fontWeight: 600 }}>Will be removed when you save</span>
        <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={() => onChange({ mode: 'keep' })}>
          Undo
        </button>
      </div>
    )
  }
  const value = edit.mode === 'change' ? edit.value : ''
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <input
        className="form-inp"
        style={{ flex: 1 }}
        type={type}
        inputMode={inputMode}
        autoComplete={type === 'password' ? 'new-password' : 'off'}
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        // Only shown after tapping Change on a saved secret, so focus it then.
        autoFocus={isSet}
        aria-label={label}
        placeholder={isSet ? 'New value (leave empty to keep)' : ''}
        value={value}
        onChange={e => onChange({ mode: 'change', value: e.target.value })}
      />
      {isSet && (
        <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={() => onChange({ mode: 'keep' })}>
          Keep
        </button>
      )}
    </div>
  )
}

/** Turn secret edits into the update payload: changed values plus `clear_fields`. */
export function secretPayload<K extends string>(edits: Partial<Record<K, SecretEdit>>): {
  values: Partial<Record<K, string>>
  clear: K[]
} {
  const values: Partial<Record<K, string>> = {}
  const clear: K[] = []
  for (const [k, e] of Object.entries(edits) as Array<[K, SecretEdit | undefined]>) {
    if (!e) continue
    if (e.mode === 'change' && e.value !== '') values[k] = e.value
    if (e.mode === 'clear') clear.push(k)
  }
  return { values, clear }
}
