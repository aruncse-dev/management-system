import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'

/**
 * Android Back closes the open sheet instead of leaving the page.
 *
 * Each open sheet owns one history entry: opening pushes `{...state, __sheet: n}`
 * (same URL, Next's own state copied so nothing else notices), Back pops it and
 * closes the top sheet. Closing a sheet any other way (Cancel, Save, ×) removes
 * its entry again with one `history.go(-n)` — batched, so "close the detail and
 * open Edit" in one tap reuses the entry instead of fighting over it.
 *
 * Our popstate listener runs in the capture phase, which fires before Next's
 * router listener at the window target, and stops it for every pop we own —
 * otherwise each Back would make Next re-route to the same URL.
 */

type Entry = { level: number; onBack: () => boolean | void }

const stack: Entry[] = []
let skipPops = 0
let skipFallback: ReturnType<typeof setTimeout> | null = null
let trimTimer: ReturnType<typeof setTimeout> | null = null
const afterTrim: Array<() => void> = []
let listening = false

const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

function currentLevel(): number {
  try {
    const s = window.history.state as { __sheet?: unknown } | null
    return s && typeof s.__sheet === 'number' ? s.__sheet : 0
  } catch {
    return 0
  }
}

function pushEntry(level: number) {
  try {
    const prev = (window.history.state && typeof window.history.state === 'object') ? window.history.state : {}
    window.history.pushState({ ...prev, __sheet: level }, '')
  } catch {
    /* history unavailable (sandboxed frame): Back simply won't close sheets */
  }
}

function flushAfter() {
  const fns = afterTrim.splice(0)
  for (const fn of fns) {
    try {
      fn()
    } catch (e) {
      console.error(e)
    }
  }
}

function endSkip() {
  if (skipFallback) clearTimeout(skipFallback)
  skipFallback = null
  skipPops = 0
  scheduleTrim()
}

function scheduleTrim() {
  if (trimTimer !== null) return
  trimTimer = setTimeout(() => {
    trimTimer = null
    if (skipPops > 0) return // a go() is still in flight; its popstate re-checks
    const want = stack.length ? stack[stack.length - 1].level : 0
    const cur = currentLevel()
    if (cur > want) {
      skipPops += 1
      // A browser that never answers go() must not leave Back swallowed forever.
      skipFallback = setTimeout(endSkip, 800)
      window.history.go(-(cur - want))
    } else {
      flushAfter()
    }
  }, 0)
}

function onPopState(e: PopStateEvent) {
  if (skipPops > 0) {
    e.stopImmediatePropagation()
    skipPops -= 1
    if (skipPops === 0) endSkip()
    return
  }
  if (!stack.length) return // not ours: let the router handle it
  e.stopImmediatePropagation()
  const landed = currentLevel()
  // Close every sheet above the entry we landed on (normally just the top one).
  for (let i = stack.length - 1; i >= 0; i--) {
    const entry = stack[i]
    if (entry.level <= landed) break
    if (entry.onBack() === false) {
      // The sheet stayed open (e.g. it asked "Discard changes?"): give it its entry back.
      pushEntry(entry.level)
      break
    }
  }
}

function ensureListener() {
  if (listening || typeof window === 'undefined') return
  listening = true
  window.addEventListener('popstate', onPopState, true)
}

/**
 * Run `fn` once every closed sheet's history entry is gone — use it to navigate
 * from inside a sheet, so the new page isn't pushed on top of a stale sheet
 * entry (and Back from it returns to the list, not to a closed sheet).
 */
export function runAfterSheetsClose(fn: () => void) {
  if (typeof window === 'undefined') return fn()
  afterTrim.push(fn)
  scheduleTrim()
}

/**
 * Give an open sheet its own history entry so Android Back closes it.
 * `onBack` returning `false` keeps the sheet open (it re-takes its entry).
 * Returns `isTop()`, true while this is the topmost open sheet — used so
 * Escape closes only the top sheet, not every sheet underneath too.
 */
export function useSheetHistory(active: boolean, onBack: () => boolean | void) {
  const onBackRef = useRef(onBack)
  onBackRef.current = onBack
  const entryRef = useRef<Entry | null>(null)

  useIsoLayoutEffect(() => {
    if (!active) return
    ensureListener()
    const level = (stack.length ? stack[stack.length - 1].level : 0) + 1
    const entry: Entry = { level, onBack: () => onBackRef.current() }
    entryRef.current = entry
    stack.push(entry)
    // An entry left by a sheet that closed in this same tap is reused.
    if (currentLevel() < level) pushEntry(level)
    return () => {
      const i = stack.indexOf(entry)
      if (i >= 0) stack.splice(i, 1)
      entryRef.current = null
      scheduleTrim()
    }
  }, [active])

  return useCallback(() => {
    const entry = entryRef.current
    return Boolean(entry) && stack[stack.length - 1] === entry
  }, [])
}

/**
 * Shared close behaviour for every sheet:
 * - Back / Escape / backdrop close a clean sheet,
 * - a sheet with unsaved edits asks "Discard changes?" first (a second Back or
 *   Escape discards; a backdrop tap never discards on its own).
 * Edits are noticed automatically from input events inside the sheet; pass
 * `dirty` to override (e.g. `false` for a search sheet).
 */
export function useSheetClose({
  active = true,
  onClose,
  dirty,
}: {
  active?: boolean
  onClose: () => void
  dirty?: boolean
}) {
  const [typed, setTyped] = useState(false)
  const [asking, setAsking] = useState(false)
  const isDirty = dirty ?? typed
  const state = useRef({ isDirty, asking, onClose })
  state.current = { isDirty, asking, onClose }

  useEffect(() => {
    if (!active) {
      setTyped(false)
      setAsking(false)
    }
  }, [active])

  /** Back / Escape: a second press while asking discards. */
  const requestClose = useCallback((): boolean => {
    const s = state.current
    if (s.isDirty && !s.asking) {
      setAsking(true)
      return false
    }
    setAsking(false)
    s.onClose()
    return true
  }, [])

  /** Backdrop tap: never discards edits by itself. */
  const backdropClose = useCallback(() => {
    const s = state.current
    if (s.isDirty) {
      setAsking(true)
      return
    }
    s.onClose()
  }, [])

  const isTop = useSheetHistory(active, requestClose)

  const markTyped = useCallback(() => setTyped(true), [])

  const prompt = asking ? (
    <DiscardPrompt
      onKeep={() => setAsking(false)}
      onDiscard={() => {
        setAsking(false)
        state.current.onClose()
      }}
    />
  ) : null

  return { requestClose, backdropClose, isTop, markTyped, prompt, isDirty }
}

export function DiscardPrompt({ onKeep, onDiscard }: { onKeep: () => void; onDiscard: () => void }) {
  const style: CSSProperties = {
    position: 'fixed',
    left: '50%',
    bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))',
    transform: 'translateX(-50%)',
    zIndex: 5,
    width: 'min(calc(100vw - 32px), 380px)',
    background: 'var(--card, #fff)',
    border: '1px solid var(--border, #E5E7EB)',
    borderRadius: 16,
    boxShadow: '0 18px 48px rgba(15, 23, 42, 0.22)',
    padding: 14,
    display: 'grid',
    gap: 10,
  }
  return (
    <div className="sheet-discard" role="alertdialog" aria-label="Discard changes?" style={style} onClick={e => e.stopPropagation()}>
      <div style={{ fontWeight: 600, fontSize: 15, color: 'var(--text)' }}>Discard changes?</div>
      <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.4 }}>What you typed in this form will be lost.</div>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" className="ui-kit-btn ui-kit-btn--soft" onClick={onKeep} autoFocus>
          Keep editing
        </button>
        <button type="button" className="ui-kit-btn ui-kit-btn--solid btn-red" onClick={onDiscard}>
          Discard
        </button>
      </div>
    </div>
  )
}

/**
 * The `.modal-bg` backdrop for sheets that build their own markup (not
 * ModalShell): Back closes, Escape closes, and a backdrop tap doesn't drop a
 * form with unsaved edits.
 */
export function SheetBackdrop({
  open = true,
  onClose,
  dirty,
  escape = true,
  className = '',
  style,
  role,
  children,
}: {
  open?: boolean
  onClose: () => void
  dirty?: boolean
  /** Set false when the sheet handles Escape itself. */
  escape?: boolean
  className?: string
  style?: CSSProperties
  role?: string
  children: ReactNode
}) {
  const sheet = useSheetClose({ active: open, onClose, dirty })
  const sheetRef = useRef(sheet)
  sheetRef.current = sheet

  useEffect(() => {
    if (!open || !escape) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !sheetRef.current.isTop()) return
      e.stopPropagation()
      sheetRef.current.requestClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, escape])

  return (
    <div
      className={`modal-bg${open ? ' open' : ''}${className ? ` ${className}` : ''}`}
      style={style}
      role={role}
      onInputCapture={sheet.markTyped}
      // The sheet inside stops propagation, as every caller's markup already does.
      onClick={() => sheet.backdropClose()}
    >
      {children}
      {sheet.prompt}
    </div>
  )
}
