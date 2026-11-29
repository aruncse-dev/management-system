/**
 * Copying to the clipboard, with secrets cleared again after 30 seconds.
 *
 * An Android keyboard keeps clipboard history, so an MPIN copied once stayed
 * readable there indefinitely. After a secret copy we wipe the clipboard — but
 * only if it still holds that secret when we can check, so something the user
 * copied since is left alone. Where the browser will not let us read the
 * clipboard without a prompt, we overwrite it best-effort.
 */

export const SECRET_CLEAR_MS = 30_000

let pending: { timer: ReturnType<typeof setTimeout>; value: string } | null = null

async function canReadClipboardSilently(): Promise<boolean> {
  try {
    const perms = (navigator as Navigator & { permissions?: Permissions }).permissions
    if (!perms?.query) return false
    const status = await perms.query({ name: 'clipboard-read' as PermissionName })
    return status.state === 'granted'
  } catch {
    return false
  }
}

async function clearIfStill(value: string) {
  try {
    if (await canReadClipboardSilently()) {
      const now = await navigator.clipboard.readText()
      if (now !== value) return
    }
    await navigator.clipboard.writeText('')
  } catch {
    /* page not focused, or clipboard blocked — nothing more we can do */
  }
}

/**
 * Copy `text`. Resolves `false` when the browser refused (no permission, not a
 * secure page, page not focused) so the caller can say so instead of claiming
 * "copied". With `secret`, the clipboard is cleared after 30 s.
 */
export async function copyToClipboard(text: string, opts: { secret?: boolean } = {}): Promise<boolean> {
  if (!text) return false
  try {
    if (!navigator.clipboard?.writeText) return false
    await navigator.clipboard.writeText(text)
  } catch {
    return false
  }
  // A newer copy replaces whatever was pending; the old secret is already gone
  // from the clipboard.
  if (pending) {
    clearTimeout(pending.timer)
    pending = null
  }
  if (opts.secret) {
    const value = text
    pending = {
      value,
      timer: setTimeout(() => {
        pending = null
        void clearIfStill(value)
      }, SECRET_CLEAR_MS),
    }
  }
  return true
}

/** Clear a pending secret now (e.g. when the vault locks). */
export function clearPendingSecretCopy() {
  if (!pending) return
  const { timer, value } = pending
  clearTimeout(timer)
  pending = null
  void clearIfStill(value)
}
