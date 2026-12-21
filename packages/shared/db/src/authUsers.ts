import { and, asc, eq } from 'drizzle-orm'
import { getDb } from './neon'
import { organizations, orgMembers } from './schema/orgs'
import { users } from './schema/users'

function dbQueryHint(e: unknown): string {
  const parts: string[] = []
  let cur: unknown = e
  for (let i = 0; i < 6 && cur; i++) {
    if (cur instanceof Error) {
      if (cur.message) parts.push(cur.message)
      cur = (cur as Error & { cause?: unknown }).cause
    } else {
      parts.push(String(cur))
      break
    }
  }
  const msg = parts.join(' — ')
  if (/fetch failed/i.test(msg)) {
    return `${msg} (Neon HTTP driver issue — restart next dev after pull; app should use pg. Run pnpm db:check)`
  }
  if (/ECONNREFUSED|ENOTFOUND|connection timeout|Connection terminated/i.test(msg)) {
    return `${msg} (cannot reach Neon — verify DATABASE_URL in .env.local, run pnpm db:check)`
  }
  if (/password authentication failed|28P01/i.test(msg)) {
    return `${msg} (rotate Neon password and update every packages/apps/*/.env.local)`
  }
  return msg || 'unknown database error'
}

export async function getUserFromDb(email: string) {
  const db = getDb()
  try {
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, email.toLowerCase()))
      .limit(1)
    return user ?? null
  } catch (e) {
    throw new Error(`users lookup failed: ${dbQueryHint(e)}. See docs/troubleshooting.md`)
  }
}

/** First active platform admin (`users.role = admin`), for PIN-only session bootstrap when `PIN_SESSION_EMAIL` is unset. */
export async function getFirstPlatformAdminEmail(): Promise<string | undefined> {
  const db = getDb()
  const [row] = await db
    .select({ email: users.email })
    .from(users)
    .where(and(eq(users.role, 'admin'), eq(users.status, 'active')))
    .orderBy(asc(users.email))
    .limit(1)
  return row?.email
}

export async function upsertUser(email: string, displayName?: string) {
  const db = getDb()
  const normalizedEmail = email.toLowerCase()
  await db
    .insert(users)
    .values({
      email: normalizedEmail,
      displayName: displayName ?? normalizedEmail.split('@')[0] ?? normalizedEmail,
      role: 'member',
      status: 'active',
      useDb: false,
    })
    .onConflictDoNothing()
}

/** Ensure a `users` row exists (e.g. before adding to an org). Does not downgrade existing admins. */
export async function ensureUserRow(email: string, displayName?: string) {
  const normalized = email.toLowerCase().trim()
  if (!normalized) return
  await upsertUser(normalized, displayName)
}

/**
 * Active orgs this user may work in — and none at all unless the user is
 * `active` themselves.
 *
 * Every app re-checks access with this on each API call (fintracker via
 * `resolveActiveOrgId`, vault via `loadVaultAccess`, staff in its API), so
 * joining `users` here is what makes suspending someone take effect at once
 * instead of when their sliding session cookie finally lapses.
 */
export async function listOrgsForUserEmail(email: string): Promise<{ id: string; name: string }[]> {
  const db = getDb()
  return db
    .select({ id: organizations.id, name: organizations.name })
    .from(orgMembers)
    .innerJoin(organizations, eq(orgMembers.orgId, organizations.id))
    .innerJoin(users, eq(users.email, orgMembers.userEmail))
    .where(
      and(
        eq(orgMembers.userEmail, email.toLowerCase()),
        eq(organizations.status, 'active'),
        eq(users.status, 'active'),
      ),
    )
    .orderBy(asc(organizations.name))
}

export async function applyDefaultOrgToSession(
  session: { activeOrgId?: string },
  email: string,
): Promise<void> {
  const orgs = await listOrgsForUserEmail(email)
  if (session.activeOrgId && orgs.some(o => o.id === session.activeOrgId)) return
  session.activeOrgId = orgs[0]?.id
}

export async function verifyProvisionedGoogleUser(
  email: string,
  displayName?: string,
): Promise<
  { allowed: true } | { allowed: false; error: string; statusCode: number }
> {
  const normalized = email.toLowerCase()
  const user = await getUserFromDb(normalized)
  if (!user) {
    return {
      allowed: false,
      error: 'Account not provisioned. Ask a platform administrator to add your account.',
      statusCode: 403,
    }
  }
  if (user.status === 'suspended') {
    return { allowed: false, error: 'Account suspended. Contact an administrator.', statusCode: 403 }
  }
  // Only `active` signs in. Checking for 'suspended' alone let any other status
  // (an admin typing 'inactive', 'disabled', …) straight through.
  if (String(user.status || '').toLowerCase() !== 'active') {
    return { allowed: false, error: 'Account inactive. Contact an administrator.', statusCode: 403 }
  }
  return { allowed: true }
}
