import crypto from 'crypto'
import type { NextApiRequest, NextApiResponse } from 'next'
import { getIronSession } from 'iron-session'
import { verifyGoogleIdToken, type FtSessionData } from '@fintracker-vault/auth'
import { getSessionOptions } from '../../../lib/session'
import { loadVaultAccess } from '../../../lib/vaultAccess'
import { UNLOCK_CREDENTIAL_MAX_AGE_S, isVaultUnlocked, unlockExpiresAt } from '../../../lib/vaultSecurity'

/**
 * Vault unlock: re-confirm who you are before secrets are shown.
 *
 *   GET                      → { unlocked, expiresAt, nonce } — a fresh one-time nonce
 *   POST { credential }      → verify a Google ID token for the SAME account,
 *                              carrying that nonce and minted moments ago, then
 *                              open a five-minute window (`vaultUnlockedAt`)
 *   POST { action: 'lock' }  → close the window now
 *
 * The nonce makes an old or captured credential useless here: only a token the
 * Google button minted for this very unlock is accepted.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store')
  let session
  try {
    session = await getIronSession<FtSessionData>(req, res, getSessionOptions())
  } catch {
    return res.status(503).json({ ok: false, error: 'Auth not configured' })
  }
  if (!session.email) {
    return res.status(401).json({ ok: false, error: 'Signed out — please sign in again.', code: 'signed_out' })
  }

  if (req.method === 'GET') {
    session.vaultUnlockNonce = crypto.randomBytes(18).toString('base64url')
    await session.save()
    const unlocked = isVaultUnlocked(session)
    return res.status(200).json({
      ok: true,
      unlocked,
      expiresAt: unlocked ? unlockExpiresAt(session) : null,
      nonce: session.vaultUnlockNonce,
    })
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST')
    return res.status(405).json({ ok: false, error: 'Method not allowed' })
  }

  const body = typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {}
  if (body.action === 'lock') {
    session.vaultUnlockedAt = undefined
    session.vaultUnlockNonce = undefined
    await session.save()
    return res.status(200).json({ ok: true, unlocked: false })
  }

  const credential = typeof body.credential === 'string' ? body.credential : ''
  if (!credential) return res.status(400).json({ ok: false, error: 'Missing credential' })

  const expectedNonce = session.vaultUnlockNonce
  // One try per nonce, whatever the outcome.
  session.vaultUnlockNonce = undefined
  await session.save()

  const verified = await verifyGoogleIdToken(credential)
  if (!verified.ok) return res.status(verified.status).json({ ok: false, error: verified.error })
  if (verified.email !== session.email.toLowerCase()) {
    return res.status(403).json({
      ok: false,
      error: `Use the account you signed in with (${session.email}).`,
      code: 'wrong_account',
    })
  }
  if (!expectedNonce || verified.nonce !== expectedNonce) {
    return res.status(401).json({ ok: false, error: 'That sign-in was not for this unlock. Please try again.', code: 'stale' })
  }
  const nowS = Math.floor(Date.now() / 1000)
  if (!verified.iat || nowS - verified.iat > UNLOCK_CREDENTIAL_MAX_AGE_S) {
    return res.status(401).json({ ok: false, error: 'That sign-in is too old. Please try again.', code: 'stale' })
  }
  try {
    const access = await loadVaultAccess(verified.email, { fresh: true })
    if (!access.active) {
      session.destroy()
      return res.status(401).json({ ok: false, error: 'Your account is no longer active.', code: 'signed_out' })
    }
  } catch (e) {
    console.error('[vault unlock] access check failed', e)
    return res.status(503).json({ ok: false, error: 'Could not check your account — try again.' })
  }

  session.vaultUnlockedAt = Date.now()
  await session.save()
  return res.status(200).json({ ok: true, unlocked: true, expiresAt: unlockExpiresAt(session) })
}
