/**
 * Pure helpers for the vault API: errors, the unlock window, masking and input
 * validation. No database access here, so every rule can be exercised by a
 * plain script.
 */

/** A request the API refuses on purpose, with the HTTP status and a machine code. */
export class HttpError extends Error {
  readonly status: number
  readonly code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** How long one unlock lasts. Reveal, copy and export all need an unlock this recent. */
export const UNLOCK_WINDOW_MS = 5 * 60_000

/** How old the Google credential used to unlock may be. Fresh button taps are seconds old. */
export const UNLOCK_CREDENTIAL_MAX_AGE_S = 10 * 60

export const LOCKED_MESSAGE = 'Unlock the vault to view or copy this.'

export function isVaultUnlocked(session: { vaultUnlockedAt?: number }, now = Date.now()): boolean {
  const at = Number(session.vaultUnlockedAt)
  return Number.isFinite(at) && at > 0 && at <= now + 5_000 && now - at < UNLOCK_WINDOW_MS
}

export function unlockExpiresAt(session: { vaultUnlockedAt?: number }): number | null {
  const at = Number(session.vaultUnlockedAt)
  return Number.isFinite(at) && at > 0 ? at + UNLOCK_WINDOW_MS : null
}

export function requireUnlocked(session: { vaultUnlockedAt?: number }, now = Date.now()): void {
  if (!isVaultUnlocked(session, now)) throw new HttpError(401, LOCKED_MESSAGE, 'locked')
}

/** Last four characters of an account number, or '' when there is none / it is too short to hint at. */
export function last4(value: string): string {
  const v = String(value || '').replace(/\s+/g, '')
  if (v.length <= 4) return ''
  return v.slice(-4)
}

/** Banking fields stored encrypted: API name → column. */
export const BANK_SECRET_FIELDS = {
  account_no: 'accountNoEnc',
  cif: 'cifEnc',
  username: 'usernameEnc',
  password: 'passwordEnc',
  transaction_password: 'transactionPasswordEnc',
  profile_password: 'profilePasswordEnc',
  mpin: 'mpinEnc',
} as const

export type BankSecretField = keyof typeof BANK_SECRET_FIELDS

/** App fields stored encrypted: API name → column. */
export const APP_SECRET_FIELDS = {
  username: 'usernameEnc',
  password: 'passwordEnc',
} as const

export type AppSecretField = keyof typeof APP_SECRET_FIELDS

export function isBankSecretField(f: unknown): f is BankSecretField {
  return typeof f === 'string' && Object.prototype.hasOwnProperty.call(BANK_SECRET_FIELDS, f)
}

export function isAppSecretField(f: unknown): f is AppSecretField {
  return typeof f === 'string' && Object.prototype.hasOwnProperty.call(APP_SECRET_FIELDS, f)
}

// ---------------------------------------------------------------- validation

const bad = (msg: string) => new HttpError(400, msg, 'invalid')

/**
 * Optional text. `undefined` stays undefined (field not sent); null or blank
 * becomes null; anything that is not a string is a 400 rather than a 500.
 */
export function optText(v: unknown, label: string, max: number): string | null | undefined {
  if (v === undefined) return undefined
  if (v === null) return null
  if (typeof v !== 'string') throw bad(`${label} must be text`)
  const s = v.trim()
  if (s.length > max) throw bad(`${label} is too long (max ${max} characters)`)
  return s || null
}

/** Required text: present, a string, not blank. */
export function reqText(v: unknown, label: string, max: number): string {
  const s = optText(v, label, max)
  if (!s) throw bad(`${label} is required`)
  return s
}

/** Required text when the field is sent at all (updates): may be omitted, never blanked. */
export function reqTextIfSent(v: unknown, label: string, max: number): string | undefined {
  if (v === undefined) return undefined
  return reqText(v, label, max)
}

/** A row id (uuid-ish) or null. */
export function optRef(v: unknown, label: string): string | null | undefined {
  return optText(v, label, 100)
}

export const SECRET_MAX = 500

/**
 * A secret on ADD: absent/blank → not stored; non-string → 400. Not trimmed —
 * a password may really end in a space.
 */
export function secretForAdd(v: unknown, label: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string') throw bad(`${label} must be text`)
  if (v.length > SECRET_MAX) throw bad(`${label} is too long`)
  return v
}

/**
 * A secret on UPDATE.
 *
 * The edit form is never pre-filled with secrets, so an empty or missing value
 * means "unchanged" and is ignored: an update can never wipe a stored secret
 * by accident. Removing one takes an explicit `clear_fields: ['mpin']`.
 *
 * Returns `undefined` (leave alone), `''` (clear) or the new value.
 */
export function secretForUpdate(v: unknown, label: string, clear: boolean): string | undefined {
  if (clear) return ''
  return secretForAdd(v, label)
}

/** `clear_fields` as a set of allowed names; anything else is a 400. */
export function clearFieldSet(v: unknown, allowed: readonly string[]): Set<string> {
  if (v === undefined || v === null) return new Set()
  if (!Array.isArray(v) || !v.every(x => typeof x === 'string' && allowed.includes(x))) {
    throw bad('clear_fields must list secret field names')
  }
  return new Set(v as string[])
}

/**
 * An optional amount. Blank or null → null (an empty field, not ₹0); a
 * non-negative number or numeric string → its string form; anything else → 400.
 */
export function optAmount(v: unknown, label: string): string | null | undefined {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim().replace(/,/g, '')) : NaN
  if (typeof v === 'string' && !v.trim()) return null
  if (!Number.isFinite(n) || n < 0) throw bad(`${label} must be a number of 0 or more`)
  if (n > 1e11) throw bad(`${label} is too large`)
  return String(n)
}

/** Boolean-ish form values. */
export function optBool(v: unknown): boolean | undefined {
  if (v === undefined) return undefined
  return v === true || v === 'true' || v === 1 || v === '1'
}

/** A list of ids, each a short string; `undefined` when not sent. */
export function optIdList(v: unknown, label: string): string[] | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.length > 50 || !v.every(x => typeof x === 'string' && x.length <= 100)) {
    throw bad(`${label} must be a list of ids`)
  }
  return v as string[]
}

/**
 * The org this request acts on: the session's, while the user is still a
 * member; otherwise the user's default org (the same rule sign-in uses in
 * `applyDefaultOrgToSession`), so an old session without `activeOrgId` keeps
 * working. `null` when the user belongs to no org at all.
 */
export function resolveOrg(sessionOrgId: string | undefined, access: { orgIds: string[] }): string | null {
  if (sessionOrgId && access.orgIds.includes(sessionOrgId)) return sessionOrgId
  return access.orgIds[0] ?? null
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`
}

/** "Arun has 2 documents and 1 policy — remove or reassign them first." */
export function personInUseMessage(
  name: string,
  links: { documents: number; policies: number; covered: number; nominee: number },
): string {
  const parts: string[] = []
  if (links.documents) parts.push(plural(links.documents, 'document'))
  if (links.policies) parts.push(plural(links.policies, 'policy', 'policies'))
  if (links.covered) parts.push(`cover on ${plural(links.covered, 'policy', 'policies')}`)
  if (links.nominee) parts.push(`${links.nominee === 1 ? 'a nominee entry' : `${links.nominee} nominee entries`}`)
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]
  return `${name || 'This person'} has ${list} — remove or reassign them first.`
}
