import { and, asc, eq, sql } from 'drizzle-orm'
import { getDb } from './neon'
import { insurance, insuranceMembers, persons, vaultDocuments } from './schema/vault'

/** Alphabetical by name, case-insensitive — this list is also every person picker. */
export async function getPersons(orgId: string) {
  const db = await getDb()
  return db
    .select()
    .from(persons)
    .where(eq(persons.orgId, orgId))
    .orderBy(asc(sql`lower(${persons.name})`))
}

export async function getPerson(orgId: string, uuid: string) {
  const db = await getDb()
  const [row] = await db
    .select()
    .from(persons)
    .where(and(eq(persons.orgId, orgId), eq(persons.uuid, uuid)))
    .limit(1)
  return row || null
}

export async function addPerson(orgId: string, data: { uuid: string; name: string; relation?: string; dob?: string | null; gender?: string; notes?: string }) {
  const db = await getDb()
  await db.insert(persons).values({
    orgId,
    uuid: data.uuid,
    name: data.name,
    relation: data.relation ?? null,
    dob: data.dob ?? null,
    gender: data.gender ?? null,
    notes: data.notes ?? null,
  })
}

export async function updatePerson(orgId: string, uuid: string, data: Partial<{ name: string; relation?: string; dob?: string | null; gender?: string; notes?: string }>) {
  const db = await getDb()
  const update: any = {}
  if (data.name !== undefined) update.name = data.name
  if (data.relation !== undefined) update.relation = data.relation
  if (data.dob !== undefined) update.dob = data.dob
  if (data.gender !== undefined) update.gender = data.gender
  if (data.notes !== undefined) update.notes = data.notes
  update.updatedAt = new Date()

  await db.update(persons).set(update).where(and(eq(persons.orgId, orgId), eq(persons.uuid, uuid)))
}

export type PersonLinkCounts = {
  documents: number
  /** Policies this person holds (`insurance.person_uuid`). */
  policies: number
  /** Policies that cover this person (`insurance_members`, role insured). */
  covered: number
  /** Policies naming this person as nominee (`insurance_members`, role nominee). */
  nominee: number
}

/** Everything in the org that still points at a person. All four reads are org-scoped. */
export async function getPersonLinkCounts(orgId: string, uuid: string): Promise<PersonLinkCounts> {
  const db = await getDb()
  const count = sql<number>`count(*)::int`
  const [[docs], [held], members] = await Promise.all([
    db
      .select({ n: count })
      .from(vaultDocuments)
      .where(and(eq(vaultDocuments.orgId, orgId), eq(vaultDocuments.personUuid, uuid))),
    db
      .select({ n: count })
      .from(insurance)
      .where(and(eq(insurance.orgId, orgId), eq(insurance.personUuid, uuid))),
    db
      .select({ role: insuranceMembers.role, n: count })
      .from(insuranceMembers)
      .where(and(eq(insuranceMembers.orgId, orgId), eq(insuranceMembers.personUuid, uuid)))
      .groupBy(insuranceMembers.role),
  ])
  const byRole = new Map(members.map(m => [m.role, Number(m.n) || 0]))
  return {
    documents: Number(docs?.n) || 0,
    policies: Number(held?.n) || 0,
    covered: byRole.get('insured') ?? 0,
    nominee: byRole.get('nominee') ?? 0,
  }
}

/**
 * Delete a person only when nothing points at them any more.
 *
 * `vault_documents.person_uuid` is NOT NULL and policies/members have no
 * foreign key, so deleting a linked person used to leave ID documents and
 * policies pointing at nobody — invisible in the UI but still in the database.
 * Nothing is cascaded: the caller gets the counts and the user decides.
 */
export async function deletePerson(
  orgId: string,
  uuid: string,
): Promise<{ deleted: true } | { deleted: false; links: PersonLinkCounts }> {
  const links = await getPersonLinkCounts(orgId, uuid)
  if (links.documents || links.policies || links.covered || links.nominee) {
    return { deleted: false, links }
  }
  const db = await getDb()
  await db.delete(persons).where(and(eq(persons.orgId, orgId), eq(persons.uuid, uuid)))
  return { deleted: true }
}

export async function getDocuments(orgId: string, personUuid?: string) {
  const db = await getDb()
  if (personUuid) {
    return db.select().from(vaultDocuments).where(and(eq(vaultDocuments.orgId, orgId), eq(vaultDocuments.personUuid, personUuid)))
  }
  return db.select().from(vaultDocuments).where(eq(vaultDocuments.orgId, orgId))
}

export async function getDocument(orgId: string, docUuid: string) {
  const db = await getDb()
  const [row] = await db
    .select()
    .from(vaultDocuments)
    .where(and(eq(vaultDocuments.orgId, orgId), eq(vaultDocuments.docUuid, docUuid)))
    .limit(1)
  return row || null
}

export async function addDocument(
  orgId: string,
  data: {
    docUuid: string
    personUuid: string
    docType: string
    docNumber?: string
    driveUrl?: string
    expiry?: string | null
    notes?: string
  },
) {
  const db = await getDb()
  await db.insert(vaultDocuments).values({
    docUuid: data.docUuid,
    orgId,
    personUuid: data.personUuid,
    docType: data.docType,
    docNumber: data.docNumber ?? null,
    driveUrl: data.driveUrl ?? null,
    expiry: data.expiry ?? null,
    notes: data.notes ?? null,
  })
}

export async function updateDocument(orgId: string, docUuid: string, data: Partial<{ personUuid: string; docType: string; docNumber?: string; driveUrl?: string; expiry?: string | null; notes?: string }>) {
  const db = await getDb()
  const update: any = {}
  if (data.personUuid !== undefined) update.personUuid = data.personUuid
  if (data.docType !== undefined) update.docType = data.docType
  if (data.docNumber !== undefined) update.docNumber = data.docNumber
  if (data.driveUrl !== undefined) update.driveUrl = data.driveUrl
  if (data.expiry !== undefined) update.expiry = data.expiry
  if (data.notes !== undefined) update.notes = data.notes

  await db
    .update(vaultDocuments)
    .set(update)
    .where(and(eq(vaultDocuments.orgId, orgId), eq(vaultDocuments.docUuid, docUuid)))
}

export async function deleteDocument(orgId: string, docUuid: string) {
  const db = await getDb()
  await db.delete(vaultDocuments).where(and(eq(vaultDocuments.orgId, orgId), eq(vaultDocuments.docUuid, docUuid)))
}
