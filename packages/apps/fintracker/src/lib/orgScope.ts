import { listOrgsForUserEmail } from '@fintracker-vault/db'

/** Refusal text when a signed-in user has no active org to work in. */
export const NO_ORG_MESSAGE =
  'Your account is not in an active organization. Ask an administrator to add you to one.'

/**
 * The org a request may read and write: the session's org if the user still
 * belongs to it, else their default org — the same choice sign-in makes
 * (`applyDefaultOrgToSession`: first active membership by name) — else null,
 * which callers turn into a 403.
 *
 * Never "no org": every FinTracker row has an `org_id`, and the old fallback
 * to `org_id IS NULL` could only ever read or write a bucket shared by
 * everyone in the same broken state. Nor the raw session value, which can
 * name an org the user has since been removed from.
 */
export async function resolveActiveOrgId(email: string, sessionOrgId: string | undefined): Promise<string | null> {
  const orgs = await listOrgsForUserEmail(email.toLowerCase())
  const oid = sessionOrgId?.trim()
  return ((oid ? orgs.find((o) => o.id === oid) : undefined) ?? orgs[0])?.id ?? null
}
