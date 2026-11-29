import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Check } from 'lucide-react'

export type ToastTone = 'ok' | 'error'

/**
 * The vault's one toast: green for done, red for "that did not work". Every
 * page used to carry its own copy of this markup, green only, so a failed copy
 * either said nothing or claimed success.
 */
export function useVaultToast() {
  const [toast, setToast] = useState<{ text: string; tone: ToastTone } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const show = useCallback((text: string, tone: ToastTone = 'ok', ms?: number) => {
    if (timer.current) clearTimeout(timer.current)
    setToast({ text, tone })
    timer.current = setTimeout(() => setToast(null), ms ?? (tone === 'error' ? 3200 : 1800))
  }, [])

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])

  const node = toast ? <VaultToast text={toast.text} tone={toast.tone} /> : null
  return { show, node }
}

export function VaultToast({ text, tone }: { text: string; tone: ToastTone }) {
  const error = tone === 'error'
  return (
    <div
      role={error ? 'alert' : 'status'}
      className={`vault-toast vault-toast--${tone}`}
      style={{
        position: 'fixed',
        left: '50%',
        bottom: 18,
        transform: 'translateX(-50%)',
        zIndex: 700,
        maxWidth: 'calc(100vw - 32px)',
        background: error ? '#FEF2F2' : '#ECFDF5',
        color: error ? '#B91C1C' : '#166534',
        border: `1px solid ${error ? '#FECACA' : '#BBF7D0'}`,
        borderRadius: 999,
        padding: '10px 14px',
        fontSize: 12,
        fontWeight: 600,
        boxShadow: error ? '0 12px 28px rgba(185, 28, 28, .14)' : '0 12px 28px rgba(22, 101, 52, .14)',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
      }}
    >
      {error ? <AlertTriangle size={14} /> : <Check size={14} />}
      <span>{text}</span>
    </div>
  )
}
