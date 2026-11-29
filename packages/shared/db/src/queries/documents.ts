/**
 * Identity-document expiry reads, for FinTracker's "Coming up" card.
 *
 * Only the document type, whose it is and the expiry date leave here — never
 * the document number or link. SELECT-only, like the rest of `queries/`.
 */
import { and, isNotNull, lte } from 'drizzle-orm'
import type { getDb } from '../neon'
import { persons, vaultDocuments } from '../schema/vault'
import { daysBetweenIsoDates, indiaToday } from '@fintracker-vault/utils'
import { scopeOf } from './scope'

type Db = ReturnType<typeof getDb>

export type ExpiringDocument = {
  docUuid: string
  docType: string
  /** The person's name, '' when the person row is gone. */
  personName: string
  /** `YYYY-MM-DD`. */
  expiry: string
  /** Negative once expired. */
  daysLeft: number
}

/** Expired documents and those expiring within `withinDays` (default 60), soonest first. */
export async function getExpiringDocuments(
  db: Db,
  orgId: string | null,
  opts?: { now?: Date; withinDays?: number },
): Promise<ExpiringDocument[]> {
  const today = indiaToday(opts?.now ?? new Date())
  const within = opts?.withinDays ?? 60
  const [y, m, d] = today.split('-').map(Number)
  const horizon = new Date(Date.UTC(y, m - 1, d + within)).toISOString().slice(0, 10)
  const [docs, people] = await Promise.all([
    db
      .select({
        docUuid: vaultDocuments.docUuid,
        docType: vaultDocuments.docType,
        personUuid: vaultDocuments.personUuid,
        expiry: vaultDocuments.expiry,
      })
      .from(vaultDocuments)
      .where(and(scopeOf(vaultDocuments, orgId), isNotNull(vaultDocuments.expiry), lte(vaultDocuments.expiry, horizon))),
    db.select({ uuid: persons.uuid, name: persons.name }).from(persons).where(scopeOf(persons, orgId)),
  ])
  const nameOf = new Map(people.map(p => [p.uuid, p.name ?? '']))
  return docs
    .map(r => {
      const expiry = String(r.expiry ?? '').slice(0, 10)
      return {
        docUuid: r.docUuid,
        docType: r.docType || 'Document',
        personName: nameOf.get(r.personUuid) ?? '',
        expiry,
        daysLeft: daysBetweenIsoDates(today, expiry),
      }
    })
    .filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.expiry))
    .sort((a, b) => a.daysLeft - b.daysLeft)
}
