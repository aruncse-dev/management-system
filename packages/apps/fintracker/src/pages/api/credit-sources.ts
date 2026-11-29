import type { NextApiRequest, NextApiResponse } from 'next'
import { getIronSession } from 'iron-session'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import type { FtSessionData } from '@fintracker-vault/auth'
import { paymentSources, getDb } from '@fintracker-vault/db'
import { dbApiErrorMessage } from '../../lib/dbApiErrorMessage'
import { getSessionOptions } from '../../lib/session'
import { NO_ORG_MESSAGE, resolveActiveOrgId } from '../../lib/orgScope'
import { cascadePaymentSourceRename, countPaymentSourceReferences, paymentSourceNameTaken } from '../../lib/paymentSourceReferences'

type ApiOk<T> = { ok: true; data: T }
type ApiErr = { ok: false; error: string }

function ok<T>(res: NextApiResponse, data: T, status = 200) {
  return res.status(status).json({ ok: true, data } satisfies ApiOk<T>)
}

function fail(res: NextApiResponse, status: number, error: string) {
  return res.status(status).json({ ok: false, error } satisfies ApiErr)
}

const CATEGORY = new Set(['credit_card', 'informal'])

function serialize(row: typeof paymentSources.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    category: row.sourceType,
    orgId: row.orgId ?? null,
    isActive: row.isActive ?? true,
    sortOrder: row.sortOrder ?? 0,
  }
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
  const session = await getIronSession<FtSessionData>(req, res, getSessionOptions())
  if (!session.email) return fail(res, 401, 'Unauthorized')
  // Membership-checked, with the user's default org as fallback; never the
  // raw session value or a null-org bucket (see `resolveActiveOrgId`).
  const orgId = await resolveActiveOrgId(session.email, session.activeOrgId)
  if (!orgId) return fail(res, 403, NO_ORG_MESSAGE)
  const db = getDb()

  if (req.method === 'GET') {
    const rows = await db
      .select()
      .from(paymentSources)
      .where(and(
        orgId ? eq(paymentSources.orgId, orgId) : isNull(paymentSources.orgId),
        inArray(paymentSources.sourceType, ['credit_card', 'informal'])
      ))
      .orderBy(asc(paymentSources.sortOrder), asc(paymentSources.name))
    return ok(res, rows.map(serialize))
  }

  if (req.method === 'POST') {
    const body = typeof req.body === 'object' && req.body ? (req.body as Record<string, unknown>) : {}
    const name = String(body.name ?? '').trim()
    if (!name) return fail(res, 400, 'Name required')
    const sourceType = String(body.category ?? '')
    if (!CATEGORY.has(sourceType)) return fail(res, 400, 'Invalid category')
    const description = body.description != null ? String(body.description) : null
    const sortOrder = typeof body.sortOrder === 'number' ? body.sortOrder : Number(body.sortOrder) || 0
    if (await paymentSourceNameTaken(db, orgId, name, '')) {
      return fail(res, 409, `Another payment source is already called “${name}”. Transactions match their source by name, so two with the same name cannot be told apart.`)
    }
    const id = crypto.randomUUID()
    await db.insert(paymentSources).values({
      id,
      orgId,
      name,
      description: description || null,
      sourceType,
      usedFor: 'both',
      isActive: body.isActive === false ? false : true,
      sortOrder,
    })
    return ok(res, { id })
  }

  if (req.method === 'PUT') {
    const body = typeof req.body === 'object' && req.body ? (req.body as Record<string, unknown>) : {}
    const id = typeof body.id === 'string' ? body.id : ''
    if (!id) return fail(res, 400, 'Missing id')
    const [prev] = await db
      .select()
      .from(paymentSources)
      .where(
        and(
          eq(paymentSources.id, id),
          orgId ? eq(paymentSources.orgId, orgId) : isNull(paymentSources.orgId),
          inArray(paymentSources.sourceType, ['credit_card', 'informal'])
        ),
      )
      .limit(1)
    if (!prev) return fail(res, 404, 'Not found')
    const name = String(body.name ?? '').trim()
    if (!name) return fail(res, 400, 'Name required')
    const sourceType = String(body.category ?? '')
    if (!CATEGORY.has(sourceType)) return fail(res, 400, 'Invalid category')
    const description = body.description != null ? String(body.description) : null
    const sortOrder = typeof body.sortOrder === 'number' ? body.sortOrder : Number(body.sortOrder) || 0
    if (await paymentSourceNameTaken(db, orgId, name, id)) {
      return fail(res, 409, `Another payment source is already called “${name}”. Transactions match their source by name, so two with the same name cannot be told apart.`)
    }
    await db
      .update(paymentSources)
      .set({
        name,
        description: description || null,
        sourceType,
        isActive: body.isActive === false ? false : true,
        sortOrder,
      })
      .where(
        and(
          eq(paymentSources.id, id),
          orgId ? eq(paymentSources.orgId, orgId) : isNull(paymentSources.orgId),
          inArray(paymentSources.sourceType, ['credit_card', 'informal'])
        ),
      )
    // Transactions name their source rather than pointing at its id, so the
    // rename has to be carried through or every existing row unlinks.
    const moved = await cascadePaymentSourceRename(db, orgId, prev.name, name)
    return ok(res, { id, renamedRows: moved })
  }

  if (req.method === 'DELETE') {
    const id = typeof req.query.id === 'string' ? req.query.id : ''
    if (!id) return fail(res, 400, 'Missing id')
    const [existing] = await db
      .select()
      .from(paymentSources)
      .where(
        and(
          eq(paymentSources.id, id),
          orgId ? eq(paymentSources.orgId, orgId) : isNull(paymentSources.orgId),
          inArray(paymentSources.sourceType, ['credit_card', 'informal'])
        ),
      )
      .limit(1)
    if (!existing) return fail(res, 404, 'Not found')
    // Nothing points back at a credit source, so deleting one used to strand its
    // history silently. Refuse and say what is in the way.
    const refs = await countPaymentSourceReferences(db, orgId, existing.name)
    if (refs > 0) {
      return fail(
        res,
        409,
        `“${existing.name}” is used by ${refs} ${refs === 1 ? 'entry' : 'entries'}. Mark it inactive instead, or move those entries first.`,
      )
    }
    await db
      .delete(paymentSources)
      .where(
        and(
          eq(paymentSources.id, id),
          orgId ? eq(paymentSources.orgId, orgId) : isNull(paymentSources.orgId),
          inArray(paymentSources.sourceType, ['credit_card', 'informal'])
        ),
      )
    return ok(res, true)
  }

  res.setHeader('Allow', 'GET, POST, PUT, DELETE')
  return fail(res, 405, 'Method not allowed')
  } catch (e) {
    console.error('[credit-sources]', e)
    return fail(res, 500, dbApiErrorMessage(e))
  }
}

export const config = {
  api: { bodyParser: { sizeLimit: '256kb' } },
}
