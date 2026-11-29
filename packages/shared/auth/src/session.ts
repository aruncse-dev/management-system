import type { SessionOptions } from 'iron-session'

export type GetFtSessionOptions = () => SessionOptions

export type FtSessionData = {
  email?: string
  authedAt?: number
  /** Active organization for multi-org users; set after Google sign-in / PIN and via org switcher. */
  activeOrgId?: string
  /**
   * Vault only: when the user last re-confirmed who they are (ms epoch).
   * Revealing, copying or exporting secrets needs this to be recent; see the
   * vault app's `/api/auth/unlock`.
   */
  vaultUnlockedAt?: number
  /** Vault only: one-time nonce the next unlock's Google credential must carry. */
  vaultUnlockNonce?: string
}

/** Separate iron-session cookie for `/admin` + `/api/admin/*` (platform console). */
export type FtAdminSessionData = {
  email?: string
  authedAt?: number
  method?: 'google'
}

/** Minimum length enforced by iron-session usage; keep in sync with middleware error copy. */
export const SESSION_SECRET_MIN_LEN = 32

export function getFtSessionOptions(cookieName: string): SessionOptions {
  const secret = process.env.SESSION_SECRET
  if (!secret || secret.length < SESSION_SECRET_MIN_LEN) {
    throw new Error(
      `SESSION_SECRET must be set to at least ${SESSION_SECRET_MIN_LEN} characters (e.g. openssl rand -base64 32). Set it in packages/apps/<app>/.env.local (gitignored). See CLAUDE.md.`,
    )
  }
  return {
    cookieName,
    password: secret,
    cookieOptions: {
      secure: process.env.NODE_ENV === 'production',
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 604800,
      path: '/',
    },
  }
}
