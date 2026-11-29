import crypto from 'crypto'
import { and, desc, eq } from 'drizzle-orm'
import type { NextApiRequest, NextApiResponse } from 'next'
import type { FtSessionData } from '@fintracker-vault/auth'
import {
  getDb,
  insurance,
  insurancePremiums,
  insuranceMembers,
  getInsurancePolicies,
  getInsurancePremiums,
  clearTransactionRefs,
  transactionIdFromMirrorId,
  unlinkTransactionMirror,
  getBankingRecords,
  getBankingRecord,
  addBankingRecord,
  updateBankingRecord,
  deleteBankingRecord,
  getVaultApps,
  getVaultApp,
  addVaultApp,
  updateVaultApp,
  deleteVaultApp,
  getPersons,
  getPerson,
  addPerson,
  updatePerson,
  deletePerson,
  getPersonLinkCounts,
  getDocuments,
  addDocument,
  updateDocument,
  deleteDocument,
  decryptSensitiveField,
  isEncryptedSensitiveField,
  bankingRecords,
  vaultApps,
  persons,
  vaultDocuments,
} from '@fintracker-vault/db'
import { POLICY_TYPES, PREMIUM_MODES, indiaToday, parsePolicyType, parsePremiumMode } from '@fintracker-vault/utils'
import {
  APP_SECRET_FIELDS,
  BANK_SECRET_FIELDS,
  HttpError,
  clearFieldSet,
  isAppSecretField,
  isBankSecretField,
  last4,
  optAmount,
  optBool,
  optIdList,
  optRef,
  optText,
  reqText,
  reqTextIfSent,
  requireUnlocked,
  secretForAdd,
  secretForUpdate,
} from './vaultSecurity'

/**
 * `transactions.ref_kind` value for a premium.
 *
 * Duplicated deliberately: fintracker writes this value, vault clears it, and a
 * shared constant would drag the register's vocabulary into the records app for
 * one string. If a third writer appears, promote it to `@fintracker-vault/db`.
 */
const INSURANCE_REF_KIND = 'insurance'

/** Policy lifecycle. Mirrors `subscriptions.status`; see the schema comment. */
const INSURANCE_STATUSES = ['active', 'lapsed', 'paid_up', 'matured'] as const

/**
 * Refusal text for editing a row the register owns.
 *
 * Amount and date on a mirrored premium come from its transaction, so an edit
 * made here is overwritten the next time that transaction is saved. Deleting is
 * allowed — that unlinks the pair — but editing in place is not.
 *
 * Worded identically to fintracker's copy, pointing at the app that owns the
 * money rather than the one showing the row.
 */
const MIRROR_READONLY_MESSAGE =
  'This premium was created from a transaction. Edit it in FinTracker → Monthly → Transactions, or delete it here to unlink the two.'


/**
 * Replace a policy's covered people with exactly this list.
 *
 * The form sends the whole set, so a diff would be more code for the same
 * result. Delete-then-insert inside one request keeps "who is covered" a single
 * fact rather than a sequence of add/remove calls that can half-apply.
 */
type Db = Awaited<ReturnType<typeof getDb>>
/** The database or an open transaction — both run the same queries. */
type DbOrTx = Db | Parameters<Parameters<Db['transaction']>[0]>[0]

async function setInsuranceMembers(
  db: DbOrTx,
  orgId: string,
  policyId: string,
  insured: unknown,
  nominees: unknown,
): Promise<void> {
  // Neither list sent means the caller is not editing people at all — leave
  // them alone rather than silently clearing the policy's members.
  if (!Array.isArray(insured) && !Array.isArray(nominees)) return

  const clean = (v: unknown) =>
    Array.isArray(v) ? [...new Set(v.map((u) => String(u ?? '').trim()).filter(Boolean))] : []

  const rows = [
    ...clean(insured).map((personUuid) => ({ personUuid, role: 'insured' })),
    ...clean(nominees).map((personUuid) => ({ personUuid, role: 'nominee' })),
  ]

  await db
    .delete(insuranceMembers)
    .where(and(whereOrgFilter(insuranceMembers, orgId), eq(insuranceMembers.policyId, policyId)))
  if (!rows.length) return
  await db.insert(insuranceMembers).values(
    rows.map((r) => ({ id: crypto.randomUUID(), orgId, policyId, ...r })),
  )
}

/** Strict parse: an unknown status is rejected rather than stored. */
function normalizeInsuranceStatus(raw: unknown): string | null {
  const v = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (!v) return null
  return (INSURANCE_STATUSES as readonly string[]).includes(v) ? v : null
}

/** Non-negative integer, or null when the value is absent or unusable. */
function parseOpeningCount(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.floor(n)
}

function ok(res: NextApiResponse, data?: unknown, traceId = '') {
  return res.status(200).json({ ok: true as const, data, ...(traceId ? { traceId } : {}) })
}

function fail(res: NextApiResponse, code: number, error: string, traceId = '') {
  return res.status(code).json({ ok: false as const, error, ...(traceId ? { traceId } : {}) })
}

export class BadDateError extends Error {}

/**
 * Normalise an optional date field from the form.
 *
 * Blank inputs arrived as `''` and went straight into Postgres `date` columns,
 * which rejects them — so a person without a DOB, an ID without an expiry, or a
 * policy without a maturity date could not be saved at all. `''`/null → NULL;
 * anything that is not a real `YYYY-MM-DD` date is a 400.
 */
function optDate(v: unknown): string | null {
  if (v === null || v === undefined) return null
  const s = String(v).trim()
  if (!s) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null
  if (!m || !d || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) {
    throw new BadDateError(`Invalid date: ${s}`)
  }
  return s
}

function num(v: string | number): number {
  if (typeof v === 'number') return v
  const parsed = parseFloat(v)
  return isNaN(parsed) ? 0 : parsed
}

function whereOrgFilter(table: any, orgId: string) {
  return eq(table.orgId, orgId)
}

function safeDecrypt(stored: string | null | undefined): string {
  if (!stored) return ''
  try {
    return decryptSensitiveField(stored)
  } catch (e) {
    if (isEncryptedSensitiveField(stored)) {
      console.error('Decryption failed:', e instanceof Error ? e.message : String(e))
      return '••••••••'
    }
    // Legacy plaintext stored before field encryption was enabled
    return stored
  }
}

/**
 * Decrypt for the encrypted export. Unlike `safeDecrypt`, a value that cannot
 * be decrypted is kept as its stored ciphertext rather than replaced with dots,
 * so a backup never silently loses data.
 */
function exportDecrypt(stored: string | null | undefined): { value: string | null; undecryptable?: string } {
  if (!stored) return { value: null }
  try {
    return { value: decryptSensitiveField(stored) }
  } catch {
    if (isEncryptedSensitiveField(stored)) return { value: null, undecryptable: stored }
    return { value: stored }
  }
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`
}

/** "Arun has 2 documents and 1 policy — remove or reassign them first." */
export function personInUseMessage(
  name: string,
  links: { documents: number; policies: number; covered: number; nominee: number },
): string {
  const parts: string[] = []
  if (links.documents) parts.push(plural(links.documents, 'document'))
  if (links.policies) parts.push(plural(links.policies, 'policy', 'policies'))
  if (links.covered) parts.push(`cover on ${plural(links.covered, 'policy', 'policies')}`)
  if (links.nominee) parts.push(`${links.nominee === 1 ? 'a nominee entry' : `${links.nominee} nominee entries`}`)
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]
  return `${name || 'This person'} has ${list} — remove or reassign them first.`
}

/** Banking row as the browser sees it: no secret values, only whether each is set. */
function bankingView(r: typeof bankingRecords.$inferSelect) {
  return {
    id: r.id,
    account_holder_name: r.holderName ?? '',
    bank_name: r.bankName,
    app_uuid: r.appUuid ?? undefined,
    ifsc: r.ifsc ?? '',
    // The card shows "A/c ••1234"; the full number needs an unlock.
    account_no_last4: last4(safeDecrypt(r.accountNoEnc)),
    has_account_no: Boolean(r.accountNoEnc),
    has_cif: Boolean(r.cifEnc),
    has_username: Boolean(r.usernameEnc),
    has_password: Boolean(r.passwordEnc),
    has_transaction_password: Boolean(r.transactionPasswordEnc),
    has_profile_password: Boolean(r.profilePasswordEnc),
    has_mpin: Boolean(r.mpinEnc),
    updated_at: r.updatedAt ? r.updatedAt.toISOString() : undefined,
  }
}

/** App row as the browser sees it: no username or password. */
function appView(r: typeof vaultApps.$inferSelect) {
  return {
    app_uuid: r.id,
    app_name: r.appName,
    category: r.category ?? '',
    logo: r.logo ?? '',
    app_link: r.appLink ?? '',
    has_username: Boolean(r.usernameEnc),
    has_password: Boolean(r.passwordEnc),
    two_factor_enabled: Boolean(r.twoFactor),
    notes: r.notes ?? '',
    updated_at: r.updatedAt.toISOString(),
  }
}

export async function handleVaultApi(
  req: NextApiRequest,
  res: NextApiResponse,
  session: FtSessionData,
  /** Resolved and membership-checked by the API entry; never empty. */
  orgId: string,
  traceId: string,
) {
  if (!orgId) throw new HttpError(403, 'No family vault selected.', 'no_org')
  const db = await getDb()
  const scopeOrgId = orgId
  const mod = String(req.query.module || req.body?.module || '')
  const action = String(req.query.action || req.body?.action || '')
  const body = req.body || {}

  // ============ GET handlers (read-only) ============

  if (req.method === 'GET') {
    // Vault/Banking reads. Never any secret values: see `bankingView`.
    if (mod === 'vault' && action === 'getEntries') {
      const rows = await getBankingRecords(scopeOrgId)
      return ok(res, rows.map(bankingView), traceId)
    }

    if (mod === 'vault' && action === 'getEntry') {
      const id = typeof req.query.id === 'string' ? req.query.id : ''
      if (!id) return fail(res, 400, 'Missing id', traceId)
      const r = await getBankingRecord(scopeOrgId, id)
      if (!r) return fail(res, 404, 'Not found', traceId)
      return ok(res, bankingView(r), traceId)
    }

    // Vault Apps reads — likewise no username/password.
    if (mod === 'vault' && action === 'getApps') {
      const rows = await getVaultApps(scopeOrgId)
      return ok(res, rows.map(appView), traceId)
    }

    if (mod === 'vault' && action === 'getApp') {
      const app_uuid = typeof req.query.app_uuid === 'string' ? req.query.app_uuid : ''
      if (!app_uuid) return fail(res, 400, 'Missing app_uuid', traceId)
      const r = await getVaultApp(scopeOrgId, app_uuid)
      if (!r) return fail(res, 404, 'Not found', traceId)
      return ok(res, appView(r), traceId)
    }

    // Insurance reads
    //
    // Reads go through `getInsurancePolicies` rather than a raw select so that
    // vault and fintracker derive the due date, the paid count and the monthly
    // cost from one implementation. Two copies of that math is how the
    // subscription cycle drifted into disagreeing screens.
    if (mod === 'insurance' && action === 'getEntries') {
      const rows = await getInsurancePolicies(db, scopeOrgId)
      return ok(
        res,
        rows.map((r) => ({
          id: r.id,
          policy_type: r.policyType,
          plan_name: r.planName,
          insurer: r.insurer,
          app_uuid: r.appId || undefined,
          policy_number: r.policyNo,
          policy_owner: r.owner,
          premium_amount: r.premium ? String(r.premium) : '',
          premium_mode: r.premiumModeRaw,
          premium_mode_label: r.premiumModeLabel,
          payment_method: r.paymentMethod,
          // Display-only, derived from issue/maturity. Never stored — the column
          // does not exist, and the form has never sent one.
          policy_term: '',
          status: r.status,
          issue_date: r.issueDate ?? '',
          maturity_date: r.maturityDate ?? '',
          sum_assured: r.sumAssured ? String(r.sumAssured) : '',
          cash_value: r.cashValue ? String(r.cashValue) : '',
          nominee_name: r.nominee,
          notes: r.notes,
          updated_at: r.updatedAt ?? undefined,
          person_uuid: r.personUuid || undefined,
          member_uuids: r.memberUuids,
          nominee_uuids: r.nomineeUuids,
          premium_payment_term_years: r.premiumPaymentTermYears,
          renews: r.renews,
          ecard_url: r.ecardUrl,
          premiums_total: r.premiumsTotal,
          premiums_remaining: r.premiumsRemaining,
          premiums_progress: r.premiumsProgress,
          last_payable_on: r.lastPayableOn ?? '',
          paid_premiums_opening: r.paidPremiumsOpening,
          paid_count: r.paidCount,
          paid_total: r.paidTotal,
          last_paid_on: r.lastPaidOn ?? '',
          next_due: r.nextDue ?? '',
          days_until_due: r.daysUntilDue,
          monthly_cost: r.monthlyCost,
        })),
        traceId,
      )
    }

    // Premium ledger. Amounts come back as numbers, not the raw numeric strings
    // the driver hands over, so the client never has to parse money.
    if (mod === 'insurance' && action === 'getPremiums') {
      const policyId = typeof req.query.policy_id === 'string' ? req.query.policy_id : undefined
      const rows = await getInsurancePremiums(db, scopeOrgId, policyId)
      return ok(
        res,
        rows.map((r) => ({
          id: r.id,
          policy_id: r.policyId,
          date: r.date,
          amount: r.amount,
          note: r.note,
          // Mirrored rows are owned by the register and read-only here.
          mirrored: transactionIdFromMirrorId(r.id) !== null,
        })),
        traceId,
      )
    }

    // Persons reads
    if (mod === 'persons' && action === 'getEntries') {
      const rows = await getPersons(scopeOrgId)
      return ok(
        res,
        rows.map((r) => ({
          person_uuid: r.uuid,
          name: r.name,
          relation: r.relation ?? '',
          dob: r.dob ? String(r.dob) : '',
          gender: r.gender ?? '',
          notes: r.notes ?? '',
          created_at: r.createdAt ? r.createdAt.toISOString() : undefined,
          updated_at: r.updatedAt ? r.updatedAt.toISOString() : undefined,
        })),
        traceId,
      )
    }

    if (mod === 'persons' && action === 'getEntry') {
      const person_uuid = typeof req.query.person_uuid === 'string' ? req.query.person_uuid : ''
      if (!person_uuid) return fail(res, 400, 'Missing person_uuid', traceId)
      const r = await getPerson(scopeOrgId, person_uuid)
      if (!r) return fail(res, 404, 'Not found', traceId)
      return ok(
        res,
        {
          person_uuid: r.uuid,
          name: r.name,
          relation: r.relation ?? '',
          dob: r.dob ? String(r.dob) : '',
          gender: r.gender ?? '',
          notes: r.notes ?? '',
          created_at: r.createdAt ? r.createdAt.toISOString() : undefined,
          updated_at: r.updatedAt ? r.updatedAt.toISOString() : undefined,
        },
        traceId,
      )
    }

    // Documents reads
    if (mod === 'documents' && action === 'getEntries') {
      const person_uuid = typeof req.query.person_uuid === 'string' ? req.query.person_uuid : undefined
      const rows = await getDocuments(scopeOrgId, person_uuid)
      return ok(
        res,
        rows.map((r) => ({
          doc_uuid: r.docUuid,
          person_uuid: r.personUuid,
          doc_type: r.docType,
          doc_number: r.docNumber ?? '',
          drive_url: r.driveUrl ?? '',
          expiry: r.expiry ? String(r.expiry) : '',
          notes: r.notes ?? '',
          created_at: r.createdAt ? r.createdAt.toISOString() : undefined,
        })),
        traceId,
      )
    }
  }

  // ============ POST handlers (mutations) ============

  if (req.method === 'POST') {
    // Banking mutations
    if (mod === 'vault') {
      /**
       * Reveal ONE secret of ONE record. The only way a secret value reaches
       * the browser, and only within five minutes of an unlock.
       */
      if (action === 'revealField') {
        requireUnlocked(session)
        const kind = body.kind === 'app' ? 'app' : body.kind === 'bank' ? 'bank' : ''
        const id = typeof body.id === 'string' ? body.id : ''
        const field = body.field
        if (!kind || !id) return fail(res, 400, 'Missing kind or id', traceId)
        if (kind === 'bank') {
          if (!isBankSecretField(field)) return fail(res, 400, 'Unknown field', traceId)
          const r = await getBankingRecord(scopeOrgId, id)
          if (!r) return fail(res, 404, 'Not found', traceId)
          return ok(res, { value: safeDecrypt(r[BANK_SECRET_FIELDS[field]]) }, traceId)
        }
        if (!isAppSecretField(field)) return fail(res, 400, 'Unknown field', traceId)
        const r = await getVaultApp(scopeOrgId, id)
        if (!r) return fail(res, 404, 'Not found', traceId)
        return ok(res, { value: safeDecrypt(r[APP_SECRET_FIELDS[field]]) }, traceId)
      }

      /**
       * Everything in this org's vault, decrypted, for the browser to encrypt
       * with the user's passphrase and download. Needs a fresh unlock.
       */
      if (action === 'exportAll') {
        requireUnlocked(session)
        const [banks, apps, people, docs, policies, premiums, members] = await Promise.all([
          db.select().from(bankingRecords).where(whereOrgFilter(bankingRecords, scopeOrgId)),
          db.select().from(vaultApps).where(whereOrgFilter(vaultApps, scopeOrgId)),
          db.select().from(persons).where(whereOrgFilter(persons, scopeOrgId)),
          db.select().from(vaultDocuments).where(whereOrgFilter(vaultDocuments, scopeOrgId)),
          db.select().from(insurance).where(whereOrgFilter(insurance, scopeOrgId)),
          db.select().from(insurancePremiums).where(whereOrgFilter(insurancePremiums, scopeOrgId)),
          db.select().from(insuranceMembers).where(whereOrgFilter(insuranceMembers, scopeOrgId)),
        ])
        const undecryptable: Array<{ table: string; id: string; field: string; stored: string }> = []
        const open = (table: string, id: string, field: string, stored: string | null) => {
          const out = exportDecrypt(stored)
          if (out.undecryptable) undecryptable.push({ table, id, field, stored: out.undecryptable })
          return out.value
        }
        return ok(
          res,
          {
            format: 'vault-export',
            version: 1,
            exported_at: new Date().toISOString(),
            banking: banks.map(r => ({
              id: r.id,
              holder_name: r.holderName,
              bank_name: r.bankName,
              ifsc: r.ifsc,
              app_uuid: r.appUuid,
              account_no: open('banking', r.id, 'account_no', r.accountNoEnc),
              cif: open('banking', r.id, 'cif', r.cifEnc),
              username: open('banking', r.id, 'username', r.usernameEnc),
              password: open('banking', r.id, 'password', r.passwordEnc),
              transaction_password: open('banking', r.id, 'transaction_password', r.transactionPasswordEnc),
              profile_password: open('banking', r.id, 'profile_password', r.profilePasswordEnc),
              mpin: open('banking', r.id, 'mpin', r.mpinEnc),
              updated_at: r.updatedAt,
            })),
            apps: apps.map(r => ({
              id: r.id,
              app_name: r.appName,
              category: r.category,
              logo: r.logo,
              app_link: r.appLink,
              username: open('apps', r.id, 'username', r.usernameEnc),
              password: open('apps', r.id, 'password', r.passwordEnc),
              two_factor: r.twoFactor,
              notes: r.notes,
              updated_at: r.updatedAt,
            })),
            persons: people,
            documents: docs,
            insurance: { policies, premiums, members },
            undecryptable,
          },
          traceId,
        )
      }

      if (action === 'addEntry') {
        const id = crypto.randomUUID()
        await addBankingRecord(scopeOrgId, {
          id,
          holderName: optText(body.account_holder_name, 'Account holder', 120) ?? undefined,
          bankName: reqText(body.bank_name, 'Bank name', 120),
          accountNoEnc: secretForAdd(body.account_no, 'Account number'),
          ifsc: optText(body.ifsc, 'IFSC', 20) ?? undefined,
          cifEnc: secretForAdd(body.cif, 'CIF'),
          usernameEnc: secretForAdd(body.username, 'Username'),
          passwordEnc: secretForAdd(body.password, 'Password'),
          transactionPasswordEnc: secretForAdd(body.transaction_password, 'Transaction password'),
          profilePasswordEnc: secretForAdd(body.profile_password, 'Profile password'),
          mpinEnc: secretForAdd(body.mpin, 'MPIN'),
          appUuid: optRef(body.app_uuid, 'App') ?? undefined,
        })
        return ok(res, id, traceId)
      }
      if (action === 'updateEntry') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return fail(res, 400, 'Missing id', traceId)
        const clear = clearFieldSet(body.clear_fields, Object.keys(BANK_SECRET_FIELDS))
        const update: Record<string, unknown> = {}
        const holder = optText(body.account_holder_name, 'Account holder', 120)
        if (holder !== undefined) update.holderName = holder
        const bank = reqTextIfSent(body.bank_name, 'Bank name', 120)
        if (bank !== undefined) update.bankName = bank
        const ifsc = optText(body.ifsc, 'IFSC', 20)
        if (ifsc !== undefined) update.ifsc = ifsc
        const appUuid = optRef(body.app_uuid, 'App')
        if (appUuid !== undefined) update.appUuid = appUuid
        // Secrets: blank or missing means unchanged; only `clear_fields` removes one.
        const secretLabels: Record<string, string> = {
          account_no: 'Account number', cif: 'CIF', username: 'Username', password: 'Password',
          transaction_password: 'Transaction password', profile_password: 'Profile password', mpin: 'MPIN',
        }
        for (const [field, column] of Object.entries(BANK_SECRET_FIELDS)) {
          const v = secretForUpdate(body[field], secretLabels[field], clear.has(field))
          if (v !== undefined) update[column] = v
        }
        const existing = await getBankingRecord(scopeOrgId, id)
        if (!existing) return fail(res, 404, 'Not found', traceId)
        await updateBankingRecord(scopeOrgId, id, update as Parameters<typeof updateBankingRecord>[2])
        return ok(res, true, traceId)
      }
      if (action === 'deleteEntry') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return fail(res, 400, 'Missing id', traceId)
        await deleteBankingRecord(scopeOrgId, id)
        return ok(res, true, traceId)
      }
      if (action === 'addApp') {
        const id = crypto.randomUUID()
        await addVaultApp(scopeOrgId, {
          id,
          appName: reqText(body.app_name, 'App name', 120),
          category: optText(body.category, 'Category', 60) ?? undefined,
          logo: optText(body.logo, 'Logo URL', 2000) ?? undefined,
          appLink: optText(body.app_link, 'App link', 2000) ?? undefined,
          usernameEnc: secretForAdd(body.username, 'Username'),
          passwordEnc: secretForAdd(body.password, 'Password'),
          twoFactor: optBool(body.two_factor_enabled) ?? false,
          notes: optText(body.notes, 'Notes', 5000) ?? undefined,
        })
        return ok(res, id, traceId)
      }
      if (action === 'updateApp') {
        const app_uuid = typeof body.app_uuid === 'string' ? body.app_uuid : ''
        if (!app_uuid) return fail(res, 400, 'Missing app_uuid', traceId)
        const clear = clearFieldSet(body.clear_fields, Object.keys(APP_SECRET_FIELDS))
        const update: Record<string, unknown> = {}
        const name = reqTextIfSent(body.app_name, 'App name', 120)
        if (name !== undefined) update.appName = name
        const category = optText(body.category, 'Category', 60)
        if (category !== undefined) update.category = category
        const logo = optText(body.logo, 'Logo URL', 2000)
        if (logo !== undefined) update.logo = logo
        const link = optText(body.app_link, 'App link', 2000)
        if (link !== undefined) update.appLink = link
        const username = secretForUpdate(body.username, 'Username', clear.has('username'))
        if (username !== undefined) update.usernameEnc = username
        const password = secretForUpdate(body.password, 'Password', clear.has('password'))
        if (password !== undefined) update.passwordEnc = password
        const twoFactor = optBool(body.two_factor_enabled)
        if (twoFactor !== undefined) update.twoFactor = twoFactor
        const notes = optText(body.notes, 'Notes', 5000)
        if (notes !== undefined) update.notes = notes
        const existing = await getVaultApp(scopeOrgId, app_uuid)
        if (!existing) return fail(res, 404, 'Not found', traceId)
        await updateVaultApp(scopeOrgId, app_uuid, update as Parameters<typeof updateVaultApp>[2])
        return ok(res, true, traceId)
      }
      if (action === 'deleteApp') {
        const app_uuid = typeof body.app_uuid === 'string' ? body.app_uuid : ''
        if (!app_uuid) return fail(res, 400, 'Missing app_uuid', traceId)
        await deleteVaultApp(scopeOrgId, app_uuid)
        return ok(res, true, traceId)
      }
    }

    // Insurance mutations
    if (mod === 'insurance') {
      if (action === 'addEntry') {
        const rawMode = typeof body.premium_mode === 'string' ? body.premium_mode.trim() : ''
        const premiumMode = rawMode ? parsePremiumMode(rawMode) : null
        if (rawMode && !premiumMode) {
          return fail(res, 400, `Premium mode must be one of: ${PREMIUM_MODES.join(', ')}`, traceId)
        }
        const status = normalizeInsuranceStatus(body.status)
        if (body.status !== undefined && body.status !== '' && !status) {
          return fail(res, 400, `Status must be one of: ${INSURANCE_STATUSES.join(', ')}`, traceId)
        }
        const rawType = typeof body.policy_type === 'string' ? body.policy_type.trim() : ''
        const policyType = rawType ? parsePolicyType(rawType) : null
        if (rawType && !policyType) {
          return fail(res, 400, `Policy type must be one of: ${POLICY_TYPES.join(', ')}`, traceId)
        }
        const id = crypto.randomUUID()
        const memberUuids = optIdList(body.member_uuids, 'Covered people')
        const nomineeUuids = optIdList(body.nominee_uuids, 'Nominees')
        const values = {
          orgId: scopeOrgId,
          id,
          policyType,
          planName: reqText(body.plan_name, 'Plan name', 200),
          insurer: optText(body.insurer, 'Insurer', 200) ?? null,
          appId: optRef(body.app_uuid, 'App') ?? null,
          policyNo: optText(body.policy_number, 'Policy number', 100) ?? null,
          owner: optText(body.policy_owner, 'Policy owner', 200) ?? null,
          premium: optAmount(body.premium_amount, 'Premium') ?? null,
          // Stored normalised so the column stops carrying five spellings of
          // one fact. `parsePremiumMode` still reads the old labels on the way in.
          premiumMode: premiumMode,
          status: status ?? 'active',
          paidPremiumsOpening: parseOpeningCount(body.paid_premiums_opening) ?? 0,
          premiumPaymentTermYears: parseOpeningCount(body.premium_payment_term_years),
          renews: body.renews === true || body.renews === 'true',
          ecardUrl: optText(body.ecard_url, 'E-card link', 2000) ?? null,
          paymentMethod: optText(body.payment_method, 'Payment method', 100) ?? null,
          issueDate: optDate(body.issue_date),
          maturityDate: optDate(body.maturity_date),
          sumAssured: optAmount(body.sum_assured, 'Sum assured') ?? null,
          cashValue: optAmount(body.cash_value, 'Cash value') ?? null,
          nominee: optText(body.nominee_name, 'Nominee name', 200) ?? null,
          notes: optText(body.notes, 'Notes', 5000) ?? null,
          personUuid: optRef(body.person_uuid, 'Person') ?? null,
        }
        // The policy and who it covers are one fact: both land or neither does.
        await db.transaction(async tx => {
          await tx.insert(insurance).values(values)
          await setInsuranceMembers(tx, scopeOrgId, id, memberUuids, nomineeUuids)
        })
        return ok(res, id, traceId)
      }
      if (action === 'updateEntry') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return fail(res, 400, 'Missing id', traceId)
        const update: any = {}
        if (body.policy_type !== undefined) {
          const rawType = String(body.policy_type ?? '').trim()
          const parsed = rawType ? parsePolicyType(rawType) : null
          if (rawType && !parsed) {
            return fail(res, 400, `Policy type must be one of: ${POLICY_TYPES.join(', ')}`, traceId)
          }
          update.policyType = parsed
        }
        const planName = reqTextIfSent(body.plan_name, 'Plan name', 200)
        if (planName !== undefined) update.planName = planName
        const insurer = optText(body.insurer, 'Insurer', 200)
        if (insurer !== undefined) update.insurer = insurer
        const appId = optRef(body.app_uuid, 'App')
        if (appId !== undefined) update.appId = appId
        const policyNo = optText(body.policy_number, 'Policy number', 100)
        if (policyNo !== undefined) update.policyNo = policyNo
        const owner = optText(body.policy_owner, 'Policy owner', 200)
        if (owner !== undefined) update.owner = owner
        // Blank means "no figure" (NULL), never ₹0.
        const premium = optAmount(body.premium_amount, 'Premium')
        if (premium !== undefined) update.premium = premium
        if (body.premium_mode !== undefined) {
          const rawMode = String(body.premium_mode ?? '').trim()
          const parsed = rawMode ? parsePremiumMode(rawMode) : null
          if (rawMode && !parsed) {
            return fail(res, 400, `Premium mode must be one of: ${PREMIUM_MODES.join(', ')}`, traceId)
          }
          update.premiumMode = parsed
        }
        if (body.status !== undefined) {
          const parsedStatus = normalizeInsuranceStatus(body.status)
          if (!parsedStatus) {
            return fail(res, 400, `Status must be one of: ${INSURANCE_STATUSES.join(', ')}`, traceId)
          }
          update.status = parsedStatus
        }
        if (body.premium_payment_term_years !== undefined) {
          update.premiumPaymentTermYears = parseOpeningCount(body.premium_payment_term_years)
        }
        if (body.renews !== undefined) {
          update.renews = body.renews === true || body.renews === 'true'
        }
        const ecardUrl = optText(body.ecard_url, 'E-card link', 2000)
        if (ecardUrl !== undefined) update.ecardUrl = ecardUrl
        if (body.paid_premiums_opening !== undefined) {
          const opening = parseOpeningCount(body.paid_premiums_opening)
          if (opening === null) {
            return fail(res, 400, 'Premiums already paid must be a whole number of 0 or more', traceId)
          }
          update.paidPremiumsOpening = opening
        }
        const paymentMethod = optText(body.payment_method, 'Payment method', 100)
        if (paymentMethod !== undefined) update.paymentMethod = paymentMethod
        if (body.issue_date !== undefined) update.issueDate = optDate(body.issue_date)
        if (body.maturity_date !== undefined) update.maturityDate = optDate(body.maturity_date)
        const sumAssured = optAmount(body.sum_assured, 'Sum assured')
        if (sumAssured !== undefined) update.sumAssured = sumAssured
        const cashValue = optAmount(body.cash_value, 'Cash value')
        if (cashValue !== undefined) update.cashValue = cashValue
        const nominee = optText(body.nominee_name, 'Nominee name', 200)
        if (nominee !== undefined) update.nominee = nominee
        const notes = optText(body.notes, 'Notes', 5000)
        if (notes !== undefined) update.notes = notes
        const personUuid = optRef(body.person_uuid, 'Person')
        if (personUuid !== undefined) update.personUuid = personUuid
        const memberUuids = optIdList(body.member_uuids, 'Covered people')
        const nomineeUuids = optIdList(body.nominee_uuids, 'Nominees')
        update.updatedAt = new Date()
        const updated = await db.transaction(async tx => {
          const rows = await tx
            .update(insurance)
            .set(update)
            .where(and(whereOrgFilter(insurance, scopeOrgId), eq(insurance.id, id)))
            .returning({ id: insurance.id })
          // Only touch members of a policy this org really owns.
          if (rows.length) await setInsuranceMembers(tx, scopeOrgId, id, memberUuids, nomineeUuids)
          return rows.length
        })
        if (!updated) return fail(res, 404, 'Policy not found', traceId)
        return ok(res, true, traceId)
      }
      /**
       * Delete a policy and everything derived from it.
       *
       * Order matters and is copied from fintracker's subscription delete:
       *
       *  1. delete the policy first, and 404 if nothing came back — a bad or
       *     cross-org id then deletes nothing at all rather than going on to
       *     clear links and ledger rows it never owned;
       *  2. clear `ref_kind`/`ref_id` on every transaction pointing here. Skip
       *     this and the next save of a still-linked transaction re-creates a
       *     premium row for a policy that no longer exists — invisible in the
       *     UI, still counted in any ledger total;
       *  3. delete the premium rows. There is no foreign key, so nothing
       *     cascades on its own.
       *
       * The transactions themselves survive, unlinked. The money did leave the
       * account; only the link to this policy is being withdrawn.
       */
      if (action === 'deleteEntry') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return fail(res, 400, 'Missing id', traceId)
        // One transaction: a failure half-way used to leave premiums or links
        // pointing at a policy that no longer existed.
        const removed = await db.transaction(async tx => {
          const gone = await tx
            .delete(insurance)
            .where(and(whereOrgFilter(insurance, scopeOrgId), eq(insurance.id, id)))
            .returning({ id: insurance.id })
          if (!gone.length) return 0
          // `clearTransactionRefs` is typed for the pool; a transaction runs the same query.
          await clearTransactionRefs(tx as unknown as Db, scopeOrgId, INSURANCE_REF_KIND, id)
          await tx
            .delete(insurancePremiums)
            .where(
              and(whereOrgFilter(insurancePremiums, scopeOrgId), eq(insurancePremiums.policyId, id)),
            )
          await tx
            .delete(insuranceMembers)
            .where(and(whereOrgFilter(insuranceMembers, scopeOrgId), eq(insuranceMembers.policyId, id)))
          return gone.length
        })
        if (!removed) return fail(res, 404, 'Policy not found', traceId)
        return ok(res, true, traceId)
      }

      /** Record a premium paid outside the register (cash, or before linking existed). */
      if (action === 'addPremium') {
        const policyId = typeof body.policy_id === 'string' ? body.policy_id.trim() : ''
        if (!policyId) return fail(res, 400, 'Missing policy_id', traceId)

        // Ownership check: without it any org could append to another's ledger.
        const [policy] = await db
          .select({ id: insurance.id })
          .from(insurance)
          .where(and(whereOrgFilter(insurance, scopeOrgId), eq(insurance.id, policyId)))
          .limit(1)
        if (!policy) return fail(res, 404, 'Policy not found', traceId)

        const amount = num(body.amount as string | number)
        if (!Number.isFinite(amount) || amount <= 0) {
          return fail(res, 400, 'Amount must be greater than zero', traceId)
        }
        // India's today, not the UTC server's (yesterday until 05:30 IST).
        const date = optDate(body.date) ?? indiaToday()
        const note = optText(body.note, 'Note', 500)

        const id = crypto.randomUUID()
        await db.insert(insurancePremiums).values({
          id,
          orgId: scopeOrgId,
          policyId,
          date,
          amount: String(amount),
          note: note ?? null,
        })
        return ok(res, id, traceId)
      }

      if (action === 'updatePremium') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return fail(res, 400, 'Missing id', traceId)
        // A mirrored row's amount and date belong to its transaction; editing
        // here would be silently overwritten on that transaction's next save.
        if (transactionIdFromMirrorId(id)) return fail(res, 409, MIRROR_READONLY_MESSAGE, traceId)

        const update: Record<string, unknown> = {}
        if (body.date !== undefined) {
          const date = optDate(body.date)
          if (!date) return fail(res, 400, 'Date is required', traceId)
          update.date = date
        }
        if (body.amount !== undefined) {
          const amount = num(body.amount as string | number)
          if (!Number.isFinite(amount) || amount <= 0) {
            return fail(res, 400, 'Amount must be greater than zero', traceId)
          }
          update.amount = String(amount)
        }
        const note = optText(body.note, 'Note', 500)
        if (note !== undefined) update.note = note
        if (!Object.keys(update).length) return ok(res, true, traceId)

        await db
          .update(insurancePremiums)
          .set(update)
          .where(and(whereOrgFilter(insurancePremiums, scopeOrgId), eq(insurancePremiums.id, id)))
        return ok(res, true, traceId)
      }

      /**
       * Delete a premium row.
       *
       * Allowed even for a mirrored row — that is how a user unlinks the pair.
       * The unlink has to follow the delete, or the transaction still points
       * here and re-creates the row on its next save.
       */
      if (action === 'deletePremium') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return fail(res, 400, 'Missing id', traceId)
        await db.transaction(async tx => {
          await tx
            .delete(insurancePremiums)
            .where(and(whereOrgFilter(insurancePremiums, scopeOrgId), eq(insurancePremiums.id, id)))
          await unlinkTransactionMirror(tx as unknown as Db, scopeOrgId, id)
        })
        return ok(res, true, traceId)
      }
    }

    // Persons mutations
    if (mod === 'persons') {
      if (action === 'addEntry') {
        const uuid = crypto.randomUUID()
        await addPerson(scopeOrgId, {
          uuid,
          name: reqText(body.name, 'Name', 120),
          relation: optText(body.relation, 'Relation', 60) ?? undefined,
          dob: optDate(body.dob),
          gender: optText(body.gender, 'Gender', 40) ?? undefined,
          notes: optText(body.notes, 'Notes', 5000) ?? undefined,
        })
        return ok(res, uuid, traceId)
      }
      if (action === 'updateEntry') {
        const uuid = typeof body.person_uuid === 'string' ? body.person_uuid : ''
        if (!uuid) return fail(res, 400, 'Missing person_uuid', traceId)
        const update: Record<string, unknown> = {}
        const name = reqTextIfSent(body.name, 'Name', 120)
        if (name !== undefined) update.name = name
        const relation = optText(body.relation, 'Relation', 60)
        if (relation !== undefined) update.relation = relation
        if (body.dob !== undefined) update.dob = optDate(body.dob)
        const gender = optText(body.gender, 'Gender', 40)
        if (gender !== undefined) update.gender = gender
        const notes = optText(body.notes, 'Notes', 5000)
        if (notes !== undefined) update.notes = notes
        await updatePerson(scopeOrgId, uuid, update as Parameters<typeof updatePerson>[2])
        return ok(res, true, traceId)
      }
      /**
       * Refused while anything still points at the person — nothing is
       * cascaded. The answer carries the counts so the sheet can say what to
       * move first.
       */
      if (action === 'deleteEntry') {
        const uuid = typeof body.person_uuid === 'string' ? body.person_uuid : ''
        if (!uuid) return fail(res, 400, 'Missing person_uuid', traceId)
        const person = await getPerson(scopeOrgId, uuid)
        if (!person) return fail(res, 404, 'Person not found', traceId)
        // `check_only`: the sheet asks first, so it can explain before the confirm.
        if (body.check_only === true) {
          const links = await getPersonLinkCounts(scopeOrgId, uuid)
          const inUse = Boolean(links.documents || links.policies || links.covered || links.nominee)
          return ok(res, { in_use: inUse, links, message: inUse ? personInUseMessage(person.name, links) : '' }, traceId)
        }
        const result = await deletePerson(scopeOrgId, uuid)
        if (!result.deleted) {
          return res.status(409).json({
            ok: false as const,
            error: personInUseMessage(person.name, result.links),
            code: 'person_in_use',
            links: result.links,
            ...(traceId ? { traceId } : {}),
          })
        }
        return ok(res, true, traceId)
      }
    }

    // Documents mutations
    if (mod === 'documents') {
      if (action === 'addEntry') {
        const personUuid = reqText(body.person_uuid, 'Person', 100)
        // The person must be one of this org's — never another family's id.
        if (!(await getPerson(scopeOrgId, personUuid))) return fail(res, 400, 'Choose a person from the list', traceId)
        const docUuid = crypto.randomUUID()
        await addDocument(scopeOrgId, {
          docUuid,
          personUuid,
          docType: reqText(body.doc_type, 'Document type', 60),
          docNumber: optText(body.doc_number, 'Document number', 100) ?? undefined,
          driveUrl: optText(body.drive_url, 'Drive URL', 2000) ?? undefined,
          expiry: optDate(body.expiry),
          notes: optText(body.notes, 'Notes', 5000) ?? undefined,
        })
        return ok(res, docUuid, traceId)
      }
      if (action === 'updateEntry') {
        const docUuid = typeof body.doc_uuid === 'string' ? body.doc_uuid : ''
        if (!docUuid) return fail(res, 400, 'Missing doc_uuid', traceId)
        const update: Record<string, unknown> = {}
        const personUuid = reqTextIfSent(body.person_uuid, 'Person', 100)
        if (personUuid !== undefined) {
          if (!(await getPerson(scopeOrgId, personUuid))) return fail(res, 400, 'Choose a person from the list', traceId)
          update.personUuid = personUuid
        }
        const docType = reqTextIfSent(body.doc_type, 'Document type', 60)
        if (docType !== undefined) update.docType = docType
        const docNumber = optText(body.doc_number, 'Document number', 100)
        if (docNumber !== undefined) update.docNumber = docNumber
        const driveUrl = optText(body.drive_url, 'Drive URL', 2000)
        if (driveUrl !== undefined) update.driveUrl = driveUrl
        if (body.expiry !== undefined) update.expiry = optDate(body.expiry)
        const notes = optText(body.notes, 'Notes', 5000)
        if (notes !== undefined) update.notes = notes
        await updateDocument(scopeOrgId, docUuid, update as Parameters<typeof updateDocument>[2])
        return ok(res, true, traceId)
      }
      if (action === 'deleteEntry') {
        const docUuid = typeof body.doc_uuid === 'string' ? body.doc_uuid : ''
        if (!docUuid) return fail(res, 400, 'Missing doc_uuid', traceId)
        await deleteDocument(scopeOrgId, docUuid)
        return ok(res, true, traceId)
      }
    }
  }

  return fail(res, 400, 'Invalid module/action', traceId)
}
