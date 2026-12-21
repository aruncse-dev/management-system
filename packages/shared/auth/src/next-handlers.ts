import type { NextApiRequest, NextApiResponse } from 'next'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { getIronSession } from 'iron-session'
import type { FtSessionData } from './session'
import type { GetFtSessionOptions } from './session'

const JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'))

type GoogleAuthHooks = {
  onVerified?: (args: { email: string; displayName?: string }) => Promise<
    | { allowed: true }
    | { allowed: false; error?: string; statusCode?: number }
  >
  /** Called after verification, before the session cookie is written (e.g. set `activeOrgId`). */
  prepareSession?: (args: { email: string; session: FtSessionData }) => Promise<void>
}

export function googleClientIdFromEnv(): string {
  return String(
    process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID ||
      process.env.VITE_GOOGLE_CLIENT_ID ||
      process.env.GOOGLE_CLIENT_ID ||
      '',
  ).trim()
}

export type VerifiedGoogleCredential = {
  ok: true
  email: string
  /** Issued-at, seconds since epoch. */
  iat?: number
  nonce?: string
}

/** Google signs ID tokens with either issuer spelling. */
export const GOOGLE_ID_TOKEN_ISSUERS = ['https://accounts.google.com', 'accounts.google.com']

/**
 * How old a sign-in credential may be. The Google button mints a new one on
 * every tap, so a real sign-in is seconds old; this only narrows how long a
 * leaked token (a log, a screenshot of devtools) could be replayed — Google's
 * own `exp` allows an hour.
 */
export const GOOGLE_ID_TOKEN_MAX_AGE_S = 10 * 60

/**
 * Verify a Google Identity Services ID token: signature (Google's JWKS),
 * issuer, audience (our client id), `exp`, an `iat` at most
 * `GOOGLE_ID_TOKEN_MAX_AGE_S` old, and a verified email address.
 *
 * Shared by sign-in (all apps, admin included) and the vault's unlock step so
 * they cannot disagree on what counts as a valid credential.
 */
export async function verifyGoogleIdToken(
  credential: string,
): Promise<VerifiedGoogleCredential | { ok: false; status: number; error: string }> {
  const clientId = googleClientIdFromEnv()
  if (!clientId) return { ok: false, status: 500, error: 'Google client ID not configured' }
  try {
    const { payload } = await jwtVerify(credential, JWKS, {
      issuer: GOOGLE_ID_TOKEN_ISSUERS,
      audience: clientId,
      maxTokenAge: GOOGLE_ID_TOKEN_MAX_AGE_S,
      algorithms: ['RS256'],
    })
    // Google says to trust `email` only when it is verified; access is keyed by
    // email, so an unverified one must never sign anybody in.
    if (payload.email_verified !== true && payload.email_verified !== 'true') {
      return { ok: false, status: 401, error: 'Google account email is not verified' }
    }
    const email = String(payload.email || '')
      .trim()
      .toLowerCase()
    if (!email) return { ok: false, status: 401, error: 'No email in token' }
    return {
      ok: true,
      email,
      iat: typeof payload.iat === 'number' ? payload.iat : undefined,
      nonce: typeof payload.nonce === 'string' ? payload.nonce : undefined,
    }
  } catch {
    return { ok: false, status: 401, error: 'Invalid token' }
  }
}

export async function handleGoogleAuthPost(
  req: NextApiRequest,
  res: NextApiResponse,
  getSessionOptions: GetFtSessionOptions,
  hooks?: GoogleAuthHooks,
) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  let sessionOptions
  try {
    sessionOptions = getSessionOptions()
  } catch {
    return res.status(503).json({ ok: false, error: 'Auth not configured' })
  }

  const body = typeof req.body === 'object' && req.body !== null ? req.body : {}
  const credential = typeof (body as { credential?: unknown }).credential === 'string'
    ? (body as { credential: string }).credential
    : ''
  if (!credential) {
    return res.status(400).json({ ok: false, error: 'Missing credential' })
  }

  const verified = await verifyGoogleIdToken(credential)
  if (!verified.ok) {
    return res.status(verified.status).json({ ok: false, error: verified.error })
  }
  const email = verified.email

  if (hooks?.onVerified) {
    const displayName =
      typeof (body as { displayName?: unknown }).displayName === 'string'
        ? (body as { displayName: string }).displayName
        : undefined
    let verdict: Awaited<ReturnType<NonNullable<GoogleAuthHooks['onVerified']>>>
    try {
      verdict = await hooks.onVerified({ email, displayName })
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e)
      console.error('[auth] onVerified database error', e)
      return res.status(503).json({
        ok: false,
        error:
          process.env.NODE_ENV === 'production'
            ? 'Database unavailable. Check DATABASE_URL in packages/apps/<app>/.env.local, run pnpm db:check, see docs/troubleshooting.md.'
            : `Database unavailable: ${detail}`,
      })
    }
    if (!verdict.allowed) {
      return res
        .status(verdict.statusCode ?? 403)
        .json({ ok: false, error: verdict.error || 'Access denied' })
    }
  }

  const session = await getIronSession<FtSessionData>(req, res, sessionOptions)
  session.email = email
  session.authedAt = Date.now()
  if (hooks?.prepareSession) {
    await hooks.prepareSession({ email, session })
  }
  await session.save()

  return res.status(200).json({ ok: true, email })
}

export async function handleSessionGet(
  req: NextApiRequest,
  res: NextApiResponse,
  getSessionOptions: GetFtSessionOptions,
) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET')
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  let sessionOptions
  try {
    sessionOptions = getSessionOptions()
  } catch {
    return res.status(200).json({ ok: true, authed: false })
  }

  const session = await getIronSession<FtSessionData>(req, res, sessionOptions)
  const email = session.email
  return res.status(200).json({
    ok: true,
    authed: Boolean(email),
    email: email || undefined,
    activeOrgId: session.activeOrgId || undefined,
  })
}

export async function handleLogoutPost(
  req: NextApiRequest,
  res: NextApiResponse,
  getSessionOptions: GetFtSessionOptions,
) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  let sessionOptions
  try {
    sessionOptions = getSessionOptions()
  } catch {
    return res.status(200).json({ ok: true })
  }

  const session = await getIronSession<FtSessionData>(req, res, sessionOptions)
  // `destroy()` itself sends the expired cookie. A `save()` after it used to add
  // a second Set-Cookie with a fresh (empty) sealed session for another 7 days.
  session.destroy()

  return res.status(200).json({ ok: true })
}
