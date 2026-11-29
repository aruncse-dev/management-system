import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Lock } from 'lucide-react'
import { ModalShell } from './ui'
import { isLockedError } from './api'
import { getClientAuthEnv } from './clientAuthEnv'
import { clearPendingSecretCopy } from './clipboard'

/**
 * The vault lock.
 *
 * Secrets (passwords, MPINs, account numbers, the export) are only served
 * within five minutes of re-confirming who you are. The server enforces that;
 * this context is the browser side of it:
 *
 *  - `withUnlock(fn)` runs `fn`; when the server answers `locked`, it shows the
 *    "Unlock to view" sheet and, once unlocked, runs `fn` again;
 *  - `lockEpoch` changes whenever the vault locks — pages drop every revealed
 *    value they hold when it does;
 *  - after five idle minutes, or when the unlock window ends, it locks.
 */

export const IDLE_LOCK_MS = 5 * 60_000

type VaultLockApi = {
  /** Bumped on every lock; clear revealed values when it changes. */
  lockEpoch: number
  /** Run `fn`; if the server says `locked`, unlock first and retry once. Resolves undefined when the user cancels. */
  withUnlock: <T>(fn: () => Promise<T>) => Promise<T | undefined>
  /** Lock now (forgets revealed values; tells the server). */
  lock: () => void
}

const VaultLockContext = createContext<VaultLockApi | null>(null)

export function useVaultLock(): VaultLockApi {
  const ctx = useContext(VaultLockContext)
  if (!ctx) throw new Error('useVaultLock must be used inside VaultLockProvider')
  return ctx
}

type Pending = { resolve: (ok: boolean) => void }

export function VaultLockProvider({ children }: { children: ReactNode }) {
  const [lockEpoch, setLockEpoch] = useState(0)
  const [sheetOpen, setSheetOpen] = useState(false)
  const pendingRef = useRef<Pending[]>([])
  const expiresAtRef = useRef<number | null>(null)
  const lastActivityRef = useRef(Date.now())
  /** True while something revealed may be on screen or a reveal happened since the last lock. */
  const dirtyRef = useRef(false)

  const lock = useCallback((tellServer = true) => {
    expiresAtRef.current = null
    dirtyRef.current = false
    clearPendingSecretCopy()
    setLockEpoch(e => e + 1)
    if (tellServer) {
      void fetch('/api/auth/unlock', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'lock' }),
      }).catch(() => undefined)
    }
  }, [])

  const requestUnlock = useCallback(() => {
    return new Promise<boolean>(resolve => {
      pendingRef.current.push({ resolve })
      setSheetOpen(true)
    })
  }, [])

  const settle = useCallback((ok: boolean, expiresAt?: number | null) => {
    if (ok) {
      expiresAtRef.current = expiresAt ?? Date.now() + IDLE_LOCK_MS
      lastActivityRef.current = Date.now()
    }
    setSheetOpen(false)
    const waiting = pendingRef.current
    pendingRef.current = []
    waiting.forEach(p => p.resolve(ok))
  }, [])

  const withUnlock = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
      try {
        const out = await fn()
        dirtyRef.current = true
        return out
      } catch (e) {
        if (!isLockedError(e)) throw e
      }
      const ok = await requestUnlock()
      if (!ok) return undefined
      const out = await fn()
      dirtyRef.current = true
      return out
    },
    [requestUnlock],
  )

  // Idle and expiry lock. Checked on a timer and whenever the page comes back
  // into view, so a phone left on the table re-locks even if timers were paused.
  useEffect(() => {
    const touch = () => {
      lastActivityRef.current = Date.now()
    }
    const check = () => {
      const now = Date.now()
      const expired = expiresAtRef.current !== null && now >= expiresAtRef.current
      const idle = now - lastActivityRef.current >= IDLE_LOCK_MS
      if ((expired || idle) && (dirtyRef.current || expiresAtRef.current !== null)) lock()
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') check()
    }
    const events: Array<keyof WindowEventMap> = ['pointerdown', 'keydown', 'touchstart']
    events.forEach(ev => window.addEventListener(ev, touch, { passive: true }))
    document.addEventListener('visibilitychange', onVisible)
    const id = window.setInterval(check, 10_000)
    return () => {
      events.forEach(ev => window.removeEventListener(ev, touch))
      document.removeEventListener('visibilitychange', onVisible)
      window.clearInterval(id)
    }
  }, [lock])

  const api = useMemo<VaultLockApi>(() => ({ lockEpoch, withUnlock, lock: () => lock(true) }), [lockEpoch, withUnlock, lock])

  return (
    <VaultLockContext.Provider value={api}>
      {children}
      {sheetOpen && <UnlockSheet onDone={settle} />}
    </VaultLockContext.Provider>
  )
}

// ------------------------------------------------------------------ the sheet

type GsiCredentialResponse = { credential?: string }
type GsiId = {
  initialize: (cfg: {
    client_id: string
    callback: (r: GsiCredentialResponse) => void
    nonce?: string
    auto_select?: boolean
    cancel_on_tap_outside?: boolean
    use_fedcm_for_prompt?: boolean
  }) => void
  renderButton: (el: HTMLElement, opts: Record<string, unknown>) => void
}
type GsiWindow = Window & { google?: { accounts?: { id?: GsiId } } }

let gsiScript: Promise<void> | null = null

function loadGsi(): Promise<void> {
  const w = window as GsiWindow
  if (w.google?.accounts?.id) return Promise.resolve()
  if (gsiScript) return gsiScript
  gsiScript = new Promise<void>((resolve, reject) => {
    const el = document.createElement('script')
    el.src = 'https://accounts.google.com/gsi/client'
    el.async = true
    el.defer = true
    el.onload = () => resolve()
    el.onerror = () => {
      gsiScript = null
      reject(new Error('Could not load Google Sign-In. Check your connection and try again.'))
    }
    document.head.appendChild(el)
  })
  return gsiScript
}

async function readUnlockState(): Promise<{ unlocked: boolean; expiresAt: number | null; nonce: string }> {
  const r = await fetch('/api/auth/unlock', { credentials: 'same-origin', cache: 'no-store' })
  const d = (await r.json().catch(() => ({}))) as { ok?: boolean; unlocked?: boolean; expiresAt?: number | null; nonce?: string; error?: string }
  if (!r.ok || !d.ok || !d.nonce) throw new Error(d.error || 'Could not start the unlock. Try again.')
  return { unlocked: Boolean(d.unlocked), expiresAt: d.expiresAt ?? null, nonce: d.nonce }
}

/**
 * "Unlock to view": confirm it is you with the same Google account, then the
 * vault stays open for five minutes.
 */
function UnlockSheet({ onDone }: { onDone: (ok: boolean, expiresAt?: number | null) => void }) {
  const { googleClientId } = getClientAuthEnv()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const buttonRef = useRef<HTMLDivElement | null>(null)
  const doneRef = useRef(onDone)
  doneRef.current = onDone

  useEffect(() => {
    let cancelled = false
    const start = async () => {
      setBusy(true)
      setError('')
      try {
        const state = await readUnlockState()
        if (cancelled) return
        // Another tab (or a moment ago) already unlocked: nothing to ask.
        if (state.unlocked) return doneRef.current(true, state.expiresAt)
        if (!googleClientId) throw new Error('Google sign-in is not configured for this app, so the vault cannot be unlocked.')
        await loadGsi()
        if (cancelled) return
        const gsi = (window as GsiWindow).google?.accounts?.id
        if (!gsi || !buttonRef.current) throw new Error('Google Sign-In did not start. Try again.')
        gsi.initialize({
          client_id: googleClientId,
          nonce: state.nonce,
          auto_select: false,
          cancel_on_tap_outside: true,
          callback: async resp => {
            if (!resp.credential) return setError('Google did not return a sign-in. Try again.')
            setBusy(true)
            setError('')
            try {
              const r = await fetch('/api/auth/unlock', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ credential: resp.credential }),
              })
              const d = (await r.json().catch(() => ({}))) as { ok?: boolean; expiresAt?: number; error?: string }
              if (!r.ok || !d.ok) {
                setError(d.error || 'Unlock failed. Try again.')
                // The nonce is single-use; fetch a new one for the next try.
                void start()
                return
              }
              doneRef.current(true, d.expiresAt)
            } catch {
              setError('Unlock request failed — check your connection.')
              setBusy(false)
            }
          },
        })
        buttonRef.current.innerHTML = ''
        gsi.renderButton(buttonRef.current, {
          type: 'standard',
          theme: 'outline',
          size: 'large',
          text: 'continue_with',
          shape: 'pill',
          width: 260,
        })
        setBusy(false)
      } catch (e) {
        if (cancelled) return
        setError(e instanceof Error ? e.message : 'Could not start the unlock.')
        setBusy(false)
      }
    }
    void start()
    return () => {
      cancelled = true
    }
  }, [googleClientId])

  return (
    <ModalShell
      title="Unlock to view"
      onClose={() => onDone(false)}
      error={error}
      className="vault-unlock-sheet"
      footer={
        <div className="ui-kit-modal-actions">
          <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={() => onDone(false)}>
            Cancel
          </button>
        </div>
      }
    >
      <div style={{ display: 'grid', gap: 14, justifyItems: 'center', textAlign: 'center', padding: '4px 0 8px' }}>
        <span style={{ display: 'inline-flex', width: 44, height: 44, borderRadius: 999, alignItems: 'center', justifyContent: 'center', background: 'rgba(var(--accent-rgb), .1)', color: 'var(--navy)' }}>
          <Lock size={20} />
        </span>
        <div style={{ fontSize: 13, color: 'var(--text)', lineHeight: 1.5, maxWidth: 320 }}>
          Confirm it&apos;s you with the Google account you signed in with. Passwords and numbers
          then stay viewable for 5 minutes.
        </div>
        <div ref={buttonRef} data-testid="unlock-google-button" style={{ minHeight: 44, display: 'grid', placeItems: 'center' }} />
        {busy && <div style={{ fontSize: 12, color: 'var(--muted)' }}>Loading…</div>}
      </div>
    </ModalShell>
  )
}
