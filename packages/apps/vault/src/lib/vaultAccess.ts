import { getUserFromDb, listOrgsForUserEmail } from '@fintracker-vault/db'

/**
 * Is this signed-in user still allowed in, and which orgs may they see?
 *
 * The session cookie slides for as long as the phone is used, so a user who
 * was set inactive, or removed from the family org, kept full access. Every
 * vault API call now asks the database — at most once per five minutes per
 * email, cached in this server instance's memory.
 */
export type VaultAccess = { active: boolean; orgIds: string[] }

const TTL_MS = 5 * 60_000
const cache = new Map<string, { at: number; access: VaultAccess }>()

export async function loadVaultAccess(email: string, opts: { fresh?: boolean } = {}): Promise<VaultAccess> {
  const key = email.trim().toLowerCase()
  const hit = cache.get(key)
  if (!opts.fresh && hit && Date.now() - hit.at < TTL_MS) return hit.access

  const user = await getUserFromDb(key)
  const active = Boolean(user) && String(user?.status || 'active').toLowerCase() === 'active'
  // Only active orgs come back, so a suspended org drops out here too.
  const orgIds = active ? (await listOrgsForUserEmail(key)).map(o => o.id) : []
  const access = { active, orgIds }
  cache.set(key, { at: Date.now(), access })
  if (cache.size > 500) {
    for (const [k, v] of cache) if (Date.now() - v.at >= TTL_MS) cache.delete(k)
  }
  return access
}
