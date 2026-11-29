import type { NextApiRequest, NextApiResponse } from 'next'
import { handleGoogleAuthPost } from '@fintracker-vault/auth'
import { applyDefaultOrgToSession, getUserFromDb, verifyProvisionedGoogleUser } from '@fintracker-vault/db'
import { getSessionOptions } from '../../../lib/session'

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  return handleGoogleAuthPost(req, res, getSessionOptions, {
    onVerified: async ({ email, displayName }) => {
      const verdict = await verifyProvisionedGoogleUser(email, displayName)
      if (!verdict.allowed) return verdict
      // The vault API only serves `active` users (see lib/vaultAccess.ts), so an
      // inactive account is refused here too rather than signing in to a
      // vault that then answers every request with "signed out".
      const user = await getUserFromDb(email)
      if (String(user?.status || 'active').toLowerCase() !== 'active') {
        return { allowed: false, error: 'Account inactive. Contact an administrator.', statusCode: 403 }
      }
      return verdict
    },
    prepareSession: async ({ email, session }) => {
      // A fresh sign-in never carries an old unlock over.
      session.vaultUnlockedAt = undefined
      session.vaultUnlockNonce = undefined
      await applyDefaultOrgToSession(session, email)
    },
  })
}
