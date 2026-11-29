import type { NextApiRequest, NextApiResponse } from 'next'
import { getIronSession } from 'iron-session'
import type { FtSessionData } from '@fintracker-vault/auth'
import { getSessionOptions } from '../../lib/session'
import { BadDateError, handleVaultApi } from '../../lib/vaultMainApi'
import { HttpError, resolveOrg } from '../../lib/vaultSecurity'
import { loadVaultAccess } from '../../lib/vaultAccess'

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  // Nothing here may be cached by the browser or a proxy: some answers carry secrets.
  res.setHeader('Cache-Control', 'no-store')
  const session = await getIronSession<FtSessionData>(req, res, getSessionOptions())
  if (!session.email) {
    return res.status(401).json({ ok: false, error: 'Signed out — please sign in again.', code: 'signed_out' })
  }
  const traceId = typeof req.query.traceId === 'string' ? req.query.traceId : ''
  try {
    // Still an active user, still in an org? Cached ~5 min per email.
    const access = await loadVaultAccess(session.email)
    if (!access.active) {
      session.destroy()
      return res.status(401).json({ ok: false, error: 'Your account is no longer active. Sign in again or ask the admin.', code: 'signed_out', traceId })
    }
    const orgId = resolveOrg(session.activeOrgId, access)
    if (!orgId) {
      return res.status(403).json({ ok: false, error: 'Your account is not part of any family vault yet. Ask the admin to add you.', code: 'no_org', traceId })
    }
    if (orgId !== session.activeOrgId) {
      session.activeOrgId = orgId
      await session.save()
    }
    return await handleVaultApi(req, res, session, orgId, traceId)
  } catch (e) {
    // Without this a thrown error became Next's HTML 500 page, which the client
    // could only report as "Unexpected HTML from API".
    if (e instanceof BadDateError) {
      return res.status(400).json({ ok: false, error: e.message, traceId })
    }
    if (e instanceof HttpError) {
      return res.status(e.status).json({ ok: false, error: e.message, ...(e.code ? { code: e.code } : {}), traceId })
    }
    console.error('[vault /api]', traceId, e)
    if (!res.headersSent) {
      return res.status(500).json({ ok: false, error: 'Server error — please try again.', traceId })
    }
  }
}
