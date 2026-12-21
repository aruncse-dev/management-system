import type { NextApiRequest, NextApiResponse } from 'next'
import { getIronSession } from 'iron-session'
import { verifyGoogleIdToken } from './next-handlers'
import type { FtAdminSessionData } from './session'
import type { GetFtSessionOptions } from './session'

type AdminGoogleHooks = {
  onVerified: (args: { email: string; displayName?: string }) => Promise<
    | { allowed: true }
    | { allowed: false; error?: string; statusCode?: number }
  >
}

export async function handleAdminGoogleAuthPost(
  req: NextApiRequest,
  res: NextApiResponse,
  getAdminSessionOptions: GetFtSessionOptions,
  hooks: AdminGoogleHooks,
) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  let sessionOptions
  try {
    sessionOptions = getAdminSessionOptions()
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

  // Same checks as every other sign-in (signature, issuer, audience, age,
  // verified email): this handler used to carry its own weaker copy.
  const verified = await verifyGoogleIdToken(credential)
  if (!verified.ok) {
    return res.status(verified.status).json({ ok: false, error: verified.error })
  }
  const email = verified.email

  const displayName =
    typeof (body as { displayName?: unknown }).displayName === 'string'
      ? (body as { displayName: string }).displayName
      : undefined
  const verdict = await hooks.onVerified({ email, displayName })
  if (!verdict.allowed) {
    return res
      .status(verdict.statusCode ?? 403)
      .json({ ok: false, error: verdict.error || 'Not a platform administrator' })
  }

  const session = await getIronSession<FtAdminSessionData>(req, res, sessionOptions)
  session.email = email
  session.method = 'google'
  session.authedAt = Date.now()
  await session.save()

  return res.status(200).json({ ok: true, email })
}

export async function handleAdminSessionGet(
  req: NextApiRequest,
  res: NextApiResponse,
  getAdminSessionOptions: GetFtSessionOptions,
) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET')
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  let sessionOptions
  try {
    sessionOptions = getAdminSessionOptions()
  } catch {
    return res.status(200).json({ ok: true, authed: false })
  }

  const session = await getIronSession<FtAdminSessionData>(req, res, sessionOptions)
  const authed = Boolean(session.authedAt && session.email)
  return res.status(200).json({
    ok: true,
    authed,
    method: session.method,
    email: session.email,
  })
}

export async function handleAdminLogoutPost(
  req: NextApiRequest,
  res: NextApiResponse,
  getAdminSessionOptions: GetFtSessionOptions,
) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  let sessionOptions
  try {
    sessionOptions = getAdminSessionOptions()
  } catch {
    return res.status(200).json({ ok: true })
  }

  const session = await getIronSession<FtAdminSessionData>(req, res, sessionOptions)
  session.destroy()
  return res.status(200).json({ ok: true })
}
