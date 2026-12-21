import type { NextApiRequest, NextApiResponse } from 'next'
import { and, desc, eq, ilike, inArray, isNull, lte, gte, ne, notInArray, or } from 'drizzle-orm'
import type { FtSessionData } from '@fintracker-vault/auth'
import type { Transaction } from '../types'
import { MNS } from '../config'
import { currentMonthYear, istIsoDate, istNow } from '../utils'
import { parseTxnAmount, readTxnInput } from './txnInput'
import { NO_ORG_MESSAGE, resolveActiveOrgId } from './orgScope'
import { budgetAppliesToLabelMonth, cycleMonthYearForDate, parseFintrackerPrefs } from '../expenseCycle'
import {
  getDb,
  budget,
  cashLoanRepayments,
  cashLoans,
  emiLoans,
  goldHistory,
  goldItems,
  goldLends,
  goldResources,
  jewelLoanRepayments,
  emiLoanRepayments,
  jewelLoans,
  lending,
  mutualFunds,
  organizations,
  otherInvestmentTxns,
  otherInvestments,
  paymentSources,
  savings,
  stocks,
  subscriptions,
  subscriptionCharges,
  transactions,
  insurance,
  insurancePremiums,
  getInsurancePolicies,
  getInsurancePremiums,
  vaultApps,
  getIntegrationProviderBySlug,
  integrationHasCredentials,
  resolveIntegrationProviderCredentials,
  getIncomeExpenseTrend,
  getDerivedMonthlyIncome,
  getAccountBalances,
  getNetWorth,
  getCommittedMonthlyOutflow,
  getLendingOutstanding,
  getLoanOutstanding,
  getExpiringDocuments,
  type CycleRange,
} from '@fintracker-vault/db'
import { buildCycleRanges, closeAllWithin, planPayoff, DEFAULT_USD_TO_INR, BILLING_CYCLES, parseBillingCycle, moneyAmount, reqText, strictIsoDate, isUuid, newClientId } from '@fintracker-vault/utils'
import { normalizeLendingSheetSlug } from './lendingSheetSlug'
import {
  loadSavingsAccountLookup,
  resolveSavingsAccountId,
  savingsAccountDisplayName,
} from './savingsAccounts'
import {
  countGoldItemsUsingResource,
  goldPledgeConflict,
  isGoldPledgeKind,
  isGoldResourceType,
  loadGoldPledgeTargets,
  loadGoldResourceLookup,
  resolveGoldResourceId,
} from './goldResources'
import {
  connectionStatusToLegacyToken,
  disconnectOrgIntegration,
  getIntegrationAuthUrl,
  getIntegrationStatus,
  requireOrgIdForIntegrations,
  syncOrgMutualFundsFromIntegrations,
  syncOrgPortfolioFromIntegrations,
  syncOrgStocksFromIntegrations,
} from './integrations'
import { publicError } from './publicError'

const BUDGET_SCOPE_KEY = '__global__'

type Db = ReturnType<typeof getDb>
/** The handle inside `db.transaction(async (tx) => …)`. */
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
/** Helpers that only read or write rows run on either, so they can join a transaction. */
type DbOrTx = Db | Tx

/**
 * The org every read and write in this request is confined to.
 *
 * There used to be a second, "legacy" mode: with no active org, or one the
 * user is not a member of, every query fell back to `org_id IS NULL` — a
 * bucket shared by everyone in the same situation. Every real row has an org,
 * so that bucket could only ever be wrong to read from or write to. Now there
 * is only an org, or a refusal.
 */
type BudgetScope = { mode: 'org'; orgId: string }

/**
 * The session's org if the user still belongs to it, else their default org —
 * the same choice sign-in makes (`applyDefaultOrgToSession`: first active
 * membership by name) — else null, which the dispatcher turns into a 403.
 */
async function resolveBudgetScope(email: string, sessionOrgId: string | undefined): Promise<BudgetScope | null> {
  const orgId = await resolveActiveOrgId(email, sessionOrgId)
  return orgId ? { mode: 'org', orgId } : null
}

function budgetRowsBaseWhere(scope: BudgetScope) {
  return eq(budget.orgId, scope.orgId)
}

/** WHERE clause for org-scoped data filtering (no user_email, only org_id). */
function whereOrgFilter(table: any, scope: BudgetScope) {
  return eq(table.orgId, scope.orgId)
}

function normalizeBudgetMonthYearKey(raw: string): string | null {
  const s = raw.trim()
  if (s === BUDGET_SCOPE_KEY) return BUDGET_SCOPE_KEY
  if (/^\d{4}-\d{2}$/.test(s)) return s
  return null
}

function resolvePostedBudgetMonthYear(
  body: Record<string, unknown>,
): { ok: true; key: string } | { ok: false; error: string } {
  const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : '')
  const direct = str('monthYear') || str('budgetMonthYear')
  if (direct) {
    const n = normalizeBudgetMonthYearKey(direct)
    if (n === null) return { ok: false, error: 'Invalid monthYear (use __global__ or YYYY-MM)' }
    return { ok: true, key: n }
  }
  const month = str('month')
  const year = str('year')
  if (month && year) {
    try {
      return { ok: true, key: monthYearKey(month, year) }
    } catch {
      return { ok: false, error: 'Invalid month/year' }
    }
  }
  return { ok: true, key: BUDGET_SCOPE_KEY }
}

/** Like `resolvePostedBudgetMonthYear`, but if the body omits month fields, use `defaultKey` (e.g. existing row). */
function resolvePostedBudgetMonthYearOrDefault(
  body: Record<string, unknown>,
  defaultKey: string,
): { ok: true; key: string } | { ok: false; error: string } {
  const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : '')
  const hasExplicit =
    str('monthYear') !== '' ||
    str('budgetMonthYear') !== '' ||
    (str('month') !== '' && str('year') !== '')
  if (!hasExplicit) return { ok: true, key: defaultKey }
  return resolvePostedBudgetMonthYear(body)
}

function readPostedBudgetRangeMonth(
  body: Record<string, unknown>,
  key: 'startMonth' | 'endMonth',
): string | null {
  if (!Object.prototype.hasOwnProperty.call(body, key)) return null
  const v = body[key]
  if (v === null || v === undefined) return null
  if (typeof v === 'string') {
    const t = v.trim()
    return t || null
  }
  return null
}

function budgetRangeFromMonths(
  startMonth: string | null,
  endMonth: string | null,
): { ok: true; startMonth: string | null; endMonth: string | null; monthYear: string } | { ok: false; error: string } {
  if (startMonth && !/^\d{4}-\d{2}$/.test(startMonth)) return { ok: false, error: 'Invalid startMonth (use YYYY-MM)' }
  if (endMonth && !/^\d{4}-\d{2}$/.test(endMonth)) return { ok: false, error: 'Invalid endMonth (use YYYY-MM)' }
  let monthYear = BUDGET_SCOPE_KEY
  if (startMonth === endMonth && startMonth) monthYear = startMonth
  return { ok: true, startMonth, endMonth, monthYear }
}

function resolvePostedBudgetRange(
  body: Record<string, unknown>,
): { ok: true; startMonth: string | null; endMonth: string | null; monthYear: string } | { ok: false; error: string } {
  return budgetRangeFromMonths(
    readPostedBudgetRangeMonth(body, 'startMonth'),
    readPostedBudgetRangeMonth(body, 'endMonth'),
  )
}

function resolvePostedBudgetRangeForUpdate(
  body: Record<string, unknown>,
  existing: { startMonth: string | null; endMonth: string | null; monthYear: string },
): { ok: true; startMonth: string | null; endMonth: string | null; monthYear: string } | { ok: false; error: string } {
  const hasStart = Object.prototype.hasOwnProperty.call(body, 'startMonth')
  const hasEnd = Object.prototype.hasOwnProperty.call(body, 'endMonth')
  if (!hasStart && !hasEnd) {
    return {
      ok: true,
      startMonth: existing.startMonth ?? null,
      endMonth: existing.endMonth ?? null,
      monthYear: existing.monthYear,
    }
  }
  const startMonth = hasStart
    ? readPostedBudgetRangeMonth(body, 'startMonth')
    : (existing.startMonth ?? null)
  const endMonth = hasEnd
    ? readPostedBudgetRangeMonth(body, 'endMonth')
    : (existing.endMonth ?? null)
  return budgetRangeFromMonths(startMonth, endMonth)
}

async function loadMergedBudgetForMonth(
  db: ReturnType<typeof getDb>,
  scope: BudgetScope,
  monthKey: string,
): Promise<{ id: string; name: string; amount: number; monthYear: string; startMonth: string | null; endMonth: string | null }[]> {
  const base = budgetRowsBaseWhere(scope)
  const rows = await db
    .select()
    .from(budget)
    .where(
      and(
        base,
        or(
          isNull(budget.startMonth),
          lte(budget.startMonth, monthKey)
        ),
        or(
          isNull(budget.endMonth),
          gte(budget.endMonth, monthKey)
        )
      )
    )
  const applicable = rows.filter(r =>
    budgetAppliesToLabelMonth(
      { monthYear: r.monthYear, startMonth: r.startMonth ?? null, endMonth: r.endMonth ?? null },
      monthKey,
    ),
  )
  const byCat = new Map<string, (typeof applicable)[number]>()
  for (const r of applicable) {
    const existing = byCat.get(r.category)
    if (!existing) {
      byCat.set(r.category, r)
    } else {
      const isCurrentPinned = r.startMonth === r.endMonth && r.startMonth !== null
      const isExistingPinned = existing.startMonth === existing.endMonth && existing.startMonth !== null
      if (isCurrentPinned && !isExistingPinned) {
        byCat.set(r.category, r)
      }
    }
  }
  return [...byCat.values()].map((r) => ({
    id: r.id,
    name: r.category,
    amount: num(r.amount),
    monthYear: r.monthYear,
    startMonth: r.startMonth ?? null,
    endMonth: r.endMonth ?? null,
  }))
}

function monthYearKey(month: string, year: string): string {
  const i = MNS.indexOf(month as (typeof MNS)[number])
  if (i < 0) throw new Error('Invalid month')
  return `${year}-${String(i + 1).padStart(2, '0')}`
}

function parseMonthYearKey(key: string): { month: string; year: string } | null {
  const m = key.match(/^(\d{4})-(\d{2})$/)
  if (!m) return null
  const mi = parseInt(m[2], 10) - 1
  if (mi < 0 || mi > 11) return null
  return { month: MNS[mi], year: m[1] }
}

function gasDateFromIso(iso: string): string {
  if (!iso) return ''
  const [y, mo, d] = iso.split('-')
  const mi = parseInt(mo, 10) - 1
  if (mi < 0 || mi > 11) return ''
  return `${d}-${MNS[mi]}-${y.slice(2)}`
}

function num(v: string | number | boolean | null | undefined): number {
  if (v === null || v === undefined || typeof v === 'boolean') return 0
  const n = typeof v === 'number' ? v : parseFloat(v)
  return Number.isFinite(n) ? n : 0
}

const OTHER_INVESTMENT_TYPES = ['land', 'shares', 'chit', 'business', 'other'] as const
function isOtherInvestmentType(v: unknown): v is (typeof OTHER_INVESTMENT_TYPES)[number] {
  return typeof v === 'string' && (OTHER_INVESTMENT_TYPES as readonly string[]).includes(v)
}

/** Largest value `numeric(10,3)` can hold: 10 digits total, 3 after the point. */
const MAX_GOLD_WEIGHT_G = 9_999_999.999

/**
 * Gold weights as a storable string, or null when unusable.
 *
 * `num()` is too permissive here — it turns unparseable input into 0 and lets
 * negatives through, both of which silently corrupt gram totals.
 */
function goldWeight(v: unknown): string | null {
  if (typeof v === 'boolean' || v === null || v === undefined) return null
  const n = typeof v === 'number' ? v : parseFloat(String(v))
  if (!Number.isFinite(n) || n <= 0 || n > MAX_GOLD_WEIGHT_G) return null
  return String(Math.round(n * 1000) / 1000)
}

// `reqText`, `moneyAmount` and `strictIsoDate` now live in
// `@fintracker-vault/utils` — the quick-add parser has to make the same
// judgements before it fills the form, and two copies is two places for the
// rule to drift.

/**
 * Canonical stored lending types.
 *
 * The column held both `REPAY` and `RECEIVED` for the same concept because the
 * write path accepted any string at all. `REPAY` is what the page and the
 * transaction mirror already send, so it wins; `RECEIVED` is still accepted on
 * input and folded into it. Anything else is rejected rather than stored —
 * previously an unrecognised type produced a row the page drops on parse,
 * leaving it in the database, counted nowhere and impossible to delete from
 * the UI.
 */
function lendingType(v: unknown): 'LEND' | 'REPAY' | null {
  const s = typeof v === 'string' ? v.trim().toUpperCase() : ''
  if (s === 'LEND') return 'LEND'
  if (s === 'REPAY' || s === 'RECEIVED') return 'REPAY'
  return null
}

function readOpeningBal(settings: unknown): Record<string, number> {
  if (!settings || typeof settings !== 'object') return {}
  const raw = (settings as Record<string, unknown>).openingBal
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    const n = typeof v === 'number' ? v : parseFloat(String(v))
    if (Number.isFinite(n)) out[k] = n
  }
  return out
}

/**
 * Optional date field: an empty string is "not set", not a date.
 *
 * The forms submit '' for a cleared date, and `typeof '' === 'string'` passed
 * straight through to a `date` column, which Postgres rejects.
 */
function optionalDate(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/**
 * Module kinds a transaction can point at. A transaction carries `ref_kind` +
 * `ref_id` — a soft reference, not a foreign key — so one entry in the register
 * can also create the module's own row.
 */
const LOAN_REF_KINDS = ['jewel_loan', 'cash_loan', 'emi_loan'] as const
type LoanRefKind = (typeof LOAN_REF_KINDS)[number]

/** Savings is referenced too, but its target is an account rather than a loan. */
const SAVINGS_REF_KIND = 'savings'

/**
 * Derived-id prefix marking a module row the register created.
 *
 * The pair is addressable from either side through this alone — there is no
 * foreign key and no join table.
 */
export const MIRROR_ID_PREFIX = 'txn:'

/**
 * Lending has no per-person table — a lending row *is* one event — so the ref
 * names the book and the person instead of an existing row: `<sheetSlug>|<name>`.
 * That keeps typo-forked balances out (the name comes from a list, never typed)
 * while staying a plain soft reference.
 */
const LENDING_REF_KIND = 'lending'
const SUBSCRIPTION_REF_KIND = 'subscription'

/**
 * Insurance premiums.
 *
 * The odd one out: the policy row lives in the *vault* app's tables, not this
 * one. The register still links to it and mirrors premiums into
 * `insurance_premiums` exactly as it does for subscriptions — same database,
 * same org scope — but every policy write belongs to vault. Reads here are
 * deliberately narrow: a label and an amount, never the vault's contents.
 */
const INSURANCE_REF_KIND = 'insurance'

const SUBSCRIPTION_STATUSES = ['active', 'cancelled'] as const

/** Accepts only the statuses the UI and `getCommittedMonthlyOutflow` understand. */
function normalizeSubscriptionStatus(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return 'active'
  const v = String(raw).trim().toLowerCase()
  return (SUBSCRIPTION_STATUSES as readonly string[]).includes(v) ? v : null
}

function parseLendingRef(refId: string): { sheetSlug: string; name: string } | null {
  const idx = refId.indexOf('|')
  if (idx <= 0) return null
  const sheetSlug = refId.slice(0, idx).trim()
  const name = refId.slice(idx + 1).trim()
  return sheetSlug && name ? { sheetSlug, name } : null
}

function isLoanRefKind(k: unknown): k is LoanRefKind {
  return typeof k === 'string' && (LOAN_REF_KINDS as readonly string[]).includes(k)
}

/** All three repayment tables share one shape, so one mirror routine covers them. */
function loanRepaymentTable(kind: LoanRefKind) {
  if (kind === 'jewel_loan') return jewelLoanRepayments
  if (kind === 'cash_loan') return cashLoanRepayments
  return emiLoanRepayments
}

/**
 * Everything that hangs off a loan, removed with it. Run inside the same
 * transaction as the loan's own delete.
 *
 * Mirrors what subscription delete does. There are no foreign keys, so a
 * deleted loan used to leave its repayments behind, and every transaction
 * still pointing at it re-created a repayment for the dead loan on its next
 * save. Transactions are unlinked, never deleted: the money did move.
 */
async function deleteLoanDependents(tx: Tx, scope: BudgetScope, kind: LoanRefKind, loanId: string): Promise<void> {
  await tx
    .update(transactions)
    .set({ refKind: null, refId: null })
    .where(and(whereOrgFilter(transactions, scope), eq(transactions.refKind, kind), eq(transactions.refId, loanId)))
  const table = loanRepaymentTable(kind)
  await tx.delete(table).where(and(whereOrgFilter(table, scope), eq(table.loanId, loanId)))
}

function readRefFromBody(body: Record<string, unknown>): { refKind: string | null; refId: string | null } {
  const kindRaw = typeof body.refKind === 'string' ? body.refKind.trim() : ''
  const idRaw = typeof body.refId === 'string' ? body.refId.trim() : ''
  if (!kindRaw || !idRaw) return { refKind: null, refId: null }
  return { refKind: kindRaw, refId: idRaw }
}

/**
 * Refusal text for editing a row the register owns.
 *
 * Amount and date on a mirrored row come from its transaction, so an edit made
 * here is overwritten the next time that transaction is saved. Deleting is
 * allowed — that unlinks the pair — but editing in place is not.
 */
const MIRROR_READONLY_MESSAGE =
  'This entry was created from a transaction. Edit it in Monthly → Transactions, or delete it here to unlink the two.'

/** The transaction id inside a mirrored row's derived id, or null if not mirrored. */
export function transactionIdFromMirrorId(id: unknown): string | null {
  const s = String(id ?? '')
  return s.startsWith(MIRROR_ID_PREFIX) ? s.slice(MIRROR_ID_PREFIX.length) : null
}

/**
 * Unlink the transaction that produced a mirrored row.
 *
 * Called when a mirrored row is deleted from the module page it appears on.
 * Clearing `ref_kind`/`ref_id` is the part that makes the deletion stick: the
 * mirror is derived state, so while the transaction still points here, the next
 * save of that transaction re-creates the row and the deletion silently undoes
 * itself.
 *
 * The transaction itself is deliberately kept. The money did leave the account
 * — that is a fact about the register — the user is only saying it should stop
 * feeding this module. Deleting spend from a screen that is not the register
 * would be far too easy to do by accident.
 *
 * A no-op for an id that is not a mirror, so callers can pass any row id.
 */
async function unlinkMirrorSource(
  db: DbOrTx,
  scope: BudgetScope,
  rowId: unknown,
): Promise<void> {
  const txnId = transactionIdFromMirrorId(rowId)
  if (!txnId) return
  await db
    .update(transactions)
    .set({ refKind: null, refId: null })
    .where(and(whereOrgFilter(transactions, scope), eq(transactions.id, txnId)))
}

/**
 * Mirror a referenced transaction into the module's own ledger.
 *
 * Covers every referencable module: the three loan types, savings deposits,
 * lending, and subscription charges. The mirrored row's id is derived from the
 * transaction id (`txn:<id>`), so the pair is addressable from either side
 * without a join table or a foreign key — re-running this for the same
 * transaction updates rather than duplicates, and deleting the transaction can
 * find its mirror exactly.
 *
 * `prevRefKind` is where the mirror used to live: a user can repoint a
 * transaction from a jewel loan to an EMI loan, and the stale row has to go
 * with it.
 *
 * Direction follows the transaction type — a loan repayment or a subscription
 * charge is money leaving, lending money out is an Expense and getting it back
 * is Income — so a link that cannot represent the current type simply does not
 * mirror rather than writing something false.
 */
/**
 * A transfer whose destination is a savings-only account is a savings deposit.
 *
 * The savings ledger and the register were entirely separate: 77 savings rows,
 * ₹8.5L, and not one matching transaction. Rather than add a second dropdown
 * for something the user already chose, the existing "Transfer To" picker is
 * enough — if it names a savings account, the deposit is mirrored.
 *
 * Accounts marked `both` are deliberately excluded: those already appear in the
 * monthly balances, so mirroring them would count the same money twice.
 */
async function resolveSavingsTransferTarget(
  db: DbOrTx,
  scope: BudgetScope,
  typeStr: string,
  transferTo: string | null,
): Promise<string | null> {
  if (typeStr !== 'Transfer' || !transferTo) return null
  const [src] = await db
    .select()
    .from(paymentSources)
    .where(
      and(
        whereOrgFilter(paymentSources, scope),
        eq(paymentSources.name, transferTo),
        eq(paymentSources.sourceType, 'account'),
        eq(paymentSources.usedFor, 'savings'),
      ),
    )
    .limit(1)
  return src?.id ?? null
}

/**
 * The amount a mirrored row should carry.
 *
 * A transaction records what actually left the account, which is often rounded
 * — a ₹30,316 EMI typed as ₹30,300. The module's ledger must not inherit that
 * rounding: an EMI schedule is contractual, so a rounded copy would leave the
 * loan permanently ₹16 short and the outstanding figure wrong.
 *
 * So wherever the target defines its own scheduled amount, the mirror uses it
 * and the transaction keeps its own. The rule is the same for every reference
 * kind; it simply has nothing to apply to where no schedule exists:
 *
 *   emi_loan      loan's `emi_amount`      — fixed, no part payment
 *   subscription  subscription's `amount`  — the plan price
 *   insurance     policy's `premium`       — the contracted premium
 *   savings       account's `rd_instalment` when the account is an RD
 *   jewel/cash    none — repayments genuinely vary, so the transaction wins
 *   lending       none — every amount is its own
 *
 * Insurance has a wrinkle the others don't: a real premium debit can carry GST
 * or a late fee, so the ledger deliberately tracks the *contract* while the
 * register keeps the actual rupees. When the exact amount matters more, deleting
 * the mirrored row unlinks the pair (keeping the transaction) and a manual
 * premium can be typed in vault instead.
 */
async function scheduledAmountFor(
  db: DbOrTx,
  scope: BudgetScope,
  kind: string,
  refId: string,
): Promise<number | null> {
  if (kind === 'emi_loan') {
    const [loan] = await db
      .select({ v: emiLoans.emiAmount })
      .from(emiLoans)
      .where(and(whereOrgFilter(emiLoans, scope), eq(emiLoans.id, refId)))
      .limit(1)
    const n = Number(loan?.v)
    return Number.isFinite(n) && n > 0 ? n : null
  }
  if (kind === SUBSCRIPTION_REF_KIND) {
    const [sub] = await db
      .select({ v: subscriptions.amount })
      .from(subscriptions)
      .where(and(whereOrgFilter(subscriptions, scope), eq(subscriptions.id, refId)))
      .limit(1)
    const n = Number(sub?.v)
    return Number.isFinite(n) && n > 0 ? n : null
  }
  if (kind === INSURANCE_REF_KIND) {
    const [policy] = await db
      .select({ v: insurance.premium })
      .from(insurance)
      .where(and(whereOrgFilter(insurance, scope), eq(insurance.id, refId)))
      .limit(1)
    const n = Number(policy?.v)
    return Number.isFinite(n) && n > 0 ? n : null
  }
  if (kind === SAVINGS_REF_KIND) {
    const [acct] = await db
      .select({ v: paymentSources.rdInstalment })
      .from(paymentSources)
      .where(and(whereOrgFilter(paymentSources, scope), eq(paymentSources.id, refId)))
      .limit(1)
    const n = Number(acct?.v)
    return Number.isFinite(n) && n > 0 ? n : null
  }
  return null
}

async function syncTransactionMirror(
  db: DbOrTx,
  scope: BudgetScope,
  orgId: string | null,
  opts: {
    txnId: string
    prevRefKind: string | null
    refKind: string | null
    refId: string | null
    isoDate: string
    amount: number
    note: string
    type: string
  },
): Promise<void> {
  const prev = isLoanRefKind(opts.prevRefKind) ? opts.prevRefKind : null
  const next =
    isLoanRefKind(opts.refKind) && opts.refId && opts.type === 'Expense' && opts.amount > 0
      ? opts.refKind
      : null
  const prevSavings = opts.prevRefKind === SAVINGS_REF_KIND
  const nextSavings = opts.refKind === SAVINGS_REF_KIND && opts.refId && opts.amount > 0
  const prevLending = opts.prevRefKind === LENDING_REF_KIND
  const nextLending =
    opts.refKind === LENDING_REF_KIND &&
    opts.refId &&
    opts.amount > 0 &&
    (opts.type === 'Expense' || opts.type === 'Income')
  const prevSub = opts.prevRefKind === SUBSCRIPTION_REF_KIND
  const nextSub =
    opts.refKind === SUBSCRIPTION_REF_KIND && opts.refId && opts.amount > 0 && opts.type === 'Expense'
  const prevIns = opts.prevRefKind === INSURANCE_REF_KIND
  // Expense-only, deliberately: a maturity payout or a claim is money coming
  // back *in* and is not a premium.
  const nextIns =
    opts.refKind === INSURANCE_REF_KIND && opts.refId && opts.amount > 0 && opts.type === 'Expense'
  if (
    !prev &&
    !next &&
    !prevSavings &&
    !nextSavings &&
    !prevLending &&
    !nextLending &&
    !prevSub &&
    !nextSub &&
    !prevIns &&
    !nextIns
  )
    return

  const pairedId = `${MIRROR_ID_PREFIX}${opts.txnId}`

  if (prevLending) {
    await db.delete(lending).where(and(whereOrgFilter(lending, scope), eq(lending.id, pairedId)))
  }
  if (nextLending && opts.refId) {
    const target = parseLendingRef(opts.refId)
    if (target) {
      await db.insert(lending).values({
        id: pairedId,
        orgId,
        sheetSlug: target.sheetSlug,
        date: opts.isoDate,
        name: target.name,
        amount: String(opts.amount),
        // Money out is a loan given; money in is that loan coming back.
        type: opts.type === 'Income' ? 'REPAY' : 'LEND',
        description: opts.note || 'From transaction',
      })
    }
  }

  if (prevSub) {
    await db
      .delete(subscriptionCharges)
      .where(and(whereOrgFilter(subscriptionCharges, scope), eq(subscriptionCharges.id, pairedId)))
  }
  if (nextSub && opts.refId) {
    const scheduled = await scheduledAmountFor(db, scope, SUBSCRIPTION_REF_KIND, opts.refId)
    await db.insert(subscriptionCharges).values({
      id: pairedId,
      orgId,
      subscriptionId: opts.refId,
      date: opts.isoDate,
      amount: String(scheduled ?? opts.amount),
      note: opts.note || 'From transaction',
    })
  }

  if (prevIns) {
    await db
      .delete(insurancePremiums)
      .where(and(whereOrgFilter(insurancePremiums, scope), eq(insurancePremiums.id, pairedId)))
  }
  if (nextIns && opts.refId) {
    const scheduled = await scheduledAmountFor(db, scope, INSURANCE_REF_KIND, opts.refId)
    await db.insert(insurancePremiums).values({
      id: pairedId,
      orgId,
      policyId: opts.refId,
      date: opts.isoDate,
      amount: String(scheduled ?? opts.amount),
      note: opts.note || 'From transaction',
    })
  }

  if (prevSavings) {
    await db.delete(savings).where(and(whereOrgFilter(savings, scope), eq(savings.id, pairedId)))
  }
  if (nextSavings && opts.refId) {
    const scheduled = await scheduledAmountFor(db, scope, SAVINGS_REF_KIND, opts.refId)
    await db.insert(savings).values({
      id: pairedId,
      orgId,
      date: opts.isoDate,
      account: opts.refId,
      amount: String(scheduled ?? opts.amount),
      description: opts.note || 'From transaction',
      // The savings ledger sees an arrival, whatever the register calls the move.
      type: 'INCOME',
      toAccount: null,
      category: null,
    })
  }
  if (prev) {
    const table = loanRepaymentTable(prev)
    await db.delete(table).where(and(whereOrgFilter(table, scope), eq(table.id, pairedId)))
  }

  if (next && opts.refId) {
    const scheduled = await scheduledAmountFor(db, scope, next, opts.refId)
    await db.insert(loanRepaymentTable(next)).values({
      id: pairedId,
      orgId,
      loanId: opts.refId,
      date: opts.isoDate,
      amount: String(scheduled ?? opts.amount),
      note: opts.note || 'From transaction',
    })
  }
}

function readTransferToFromBody(body: Record<string, unknown>, typeStr: string): string | null {
  if (String(typeStr) !== 'Transfer') return null
  const raw =
    typeof body.transferTo === 'string'
      ? body.transferTo
      : typeof body.transfer_to === 'string'
        ? body.transfer_to
        : ''
  const t = raw.trim()
  return t.length ? t : null
}

/** Most rows one cross-month search returns. */
const SEARCH_LIMIT = 200

function rowFromDb(r: typeof transactions.$inferSelect): Transaction {
  const tt = r.transferTo?.trim()
  return {
    id: r.id,
    date: gasDateFromIso(String(r.date)),
    desc: r.description,
    a: num(r.amount),
    c: r.category ?? '',
    t: r.type as Transaction['t'],
    m: r.mode ?? '',
    notes: r.notes ?? '',
    ...(tt ? { transferTo: tt } : {}),
    ...(r.refKind && r.refId ? { refKind: r.refKind, refId: r.refId } : {}),
  }
}

/** `YYYY-MM` cycle label for a stored ISO date under the scope's current anchor. */
async function cycleLabelForIsoDate(
  db: ReturnType<typeof getDb>,
  email: string,
  scope: BudgetScope,
  iso: string,
): Promise<string> {
  const prefs = parseFintrackerPrefs(await loadFintrackerSettingsJson(db, email, scope))
  const { month, year } = cycleMonthYearForDate(iso, prefs)
  return monthYearKey(month, year)
}

async function loadFintrackerSettingsJson(
  db: ReturnType<typeof getDb>,
  _email: string,
  scope: BudgetScope,
): Promise<Record<string, unknown>> {
  const [row] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, scope.orgId))
    .limit(1)
  const s = row?.settings
  return (s && typeof s === 'object' ? s : {}) as Record<string, unknown>
}

async function mergeOrgSettings(
  db: ReturnType<typeof getDb>,
  orgId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const [row] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1)
  const prev = (row?.settings && typeof row.settings === 'object' ? row.settings : {}) as Record<string, unknown>
  await db
    .update(organizations)
    .set({
      settings: { ...prev, ...patch },
      updatedAt: new Date(),
    })
    .where(eq(organizations.id, orgId))
}

async function mergeFintrackerSettings(
  db: ReturnType<typeof getDb>,
  _email: string,
  scope: BudgetScope,
  patch: Record<string, unknown>,
): Promise<void> {
  await mergeOrgSettings(db, scope.orgId, patch)
}

async function computeMonths(db: ReturnType<typeof getDb>, scope: BudgetScope) {
  const txMonths = await db
    .select({ k: transactions.monthYear })
    .from(transactions)
    .where(whereOrgFilter(transactions, scope))
    .groupBy(transactions.monthYear)
  const bMonths = await db
    .select({ k: budget.monthYear })
    .from(budget)
    .where(budgetRowsBaseWhere(scope))
    .groupBy(budget.monthYear)

  const keySet = new Set<string>()
  for (const r of txMonths) {
    if (r.k) keySet.add(r.k)
  }
  for (const r of bMonths) {
    if (r.k && r.k !== BUDGET_SCOPE_KEY) keySet.add(r.k)
  }

  // India's calendar month, not the server's (UTC) one.
  const now = istNow()
  for (let i = 0; i < 24; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
    keySet.add(monthYearKey(MNS[d.getMonth()], String(d.getFullYear())))
  }
  try {
    const c = currentMonthYear()
    keySet.add(monthYearKey(c.month, c.year))
  } catch {
    /* ignore */
  }

  const refs: { month: string; year: string }[] = []
  for (const k of keySet) {
    const p = parseMonthYearKey(k)
    if (p) refs.push(p)
  }
  refs.sort((a, b) => monthYearKey(a.month, a.year).localeCompare(monthYearKey(b.month, b.year)))
  return refs
}


function ok<T>(res: NextApiResponse, data: T, traceId?: string) {
  return res.status(200).json({ ok: true as const, data, ...(traceId ? { traceId } : {}) })
}

function fail(res: NextApiResponse, status: number, error: string, traceId?: string) {
  return res.status(status).json({ ok: false as const, error, ...(traceId ? { traceId } : {}) })
}

export async function handleFintrackerMainApi(req: NextApiRequest, res: NextApiResponse, session: FtSessionData) {
  const traceId =
    typeof req.query.traceId === 'string'
      ? req.query.traceId
      : typeof req.body?.traceId === 'string'
        ? req.body.traceId
        : undefined

  let db: ReturnType<typeof getDb>
  try {
    db = getDb()
  } catch (e) {
    console.error('[fintracker /api] database unavailable', traceId, e)
    return fail(res, 500, publicError(e, 'Database unavailable — try again in a moment.'), traceId)
  }

  const emailRaw = session.email
  if (!emailRaw) {
    return fail(res, 401, 'Unauthorized', traceId)
  }
  const em = emailRaw.toLowerCase()

  try {
    // Inside the try: on a cold start this is the first query, and a DB error
    // here used to escape as Next's plain-text 500, which the client then
    // failed to parse as JSON.
    const resolvedScope = await resolveBudgetScope(em, session.activeOrgId)
    if (!resolvedScope) {
      return fail(res, 403, NO_ORG_MESSAGE, traceId)
    }
    const budgetScope: BudgetScope = resolvedScope
    /** Every write is stamped with the resolved org, never a stale session value. */
    const scopeOrgId: string = budgetScope.orgId

    if (req.method === 'GET') {
      const action = typeof req.query.action === 'string' ? req.query.action : ''
      const mod = typeof req.query.module === 'string' ? req.query.module : ''

      if (mod === 'settings' && action === 'get') {
        const s = (await loadFintrackerSettingsJson(db, em, budgetScope)) as Record<string, string | number | boolean>
        const fintracker = parseFintrackerPrefs(s)
        return ok(res, {
          goldRate: num(s.goldRate),
          goldRateUpdatedAt: typeof s.goldRateUpdatedAt === 'string' ? s.goldRateUpdatedAt : undefined,
          usdToInr: s.usdToInr !== undefined ? num(s.usdToInr) : undefined,
          currency: s.currency || 'INR',
          roundOff: s.roundOff !== false,
          loansSpreadsheetId: s.loansSpreadsheetId ? String(s.loansSpreadsheetId) : undefined,
          emiSheetName: s.emiSheetName ? String(s.emiSheetName) : undefined,
          expensesSheetId: s.expensesSheetId ? String(s.expensesSheetId) : undefined,
          assetsSheetId: s.assetsSheetId ? String(s.assetsSheetId) : undefined,
          fintracker,
          fintrackerJson: JSON.stringify(fintracker),
        })
      }

      if ((mod === 'integrations' || mod === 'stocks') && action === 'getTokenStatus') {
        const provider =
          typeof req.query.provider === 'string' && req.query.provider.trim()
            ? req.query.provider.trim()
            : 'upstox'
        const orgId = await requireOrgIdForIntegrations(em, session.activeOrgId)
        if (!orgId) return ok(res, { hasToken: false }, traceId)
        const status = await getIntegrationStatus(orgId, provider)
        return ok(res, connectionStatusToLegacyToken(status), traceId)
      }

      if ((mod === 'integrations' || mod === 'stocks') && action === 'getAuthUrl') {
        const provider =
          typeof req.query.provider === 'string' && req.query.provider.trim()
            ? req.query.provider.trim()
            : 'upstox'
        const orgId = await requireOrgIdForIntegrations(em, session.activeOrgId)
        if (!orgId) return fail(res, 400, 'Organization required for integrations', traceId)
        const auth = await getIntegrationAuthUrl(orgId, provider, em, req.headers)
        if (!auth) {
          const row = await getIntegrationProviderBySlug(provider)
          if (!row || !integrationHasCredentials(row)) {
            return fail(
              res,
              400,
              'Integration API key and secret are missing. Set them in Admin → Integrations or via INTEGRATION_<SLUG>_CLIENT_ID / _CLIENT_SECRET env.',
              traceId,
            )
          }
          // `integrationHasCredentials` only proves the encrypted column is
          // non-empty; it cannot tell whether the value decrypts. Without
          // FIELD_ENCRYPTION_KEY the secret silently resolves to '' and this
          // used to surface as "not enabled for this organization", sending
          // you to check org config that was already correct.
          if (!(await resolveIntegrationProviderCredentials(row))) {
            return fail(
              res,
              500,
              'Integration secret could not be decrypted. Set FIELD_ENCRYPTION_KEY (32+ chars) to the same value used when the secret was saved, or re-enter the secret in Admin → Integrations. See ai/docs/sensitive-field-encryption.md.',
              traceId,
            )
          }
          return fail(res, 501, 'Integration is not configured or not enabled for this organization.', traceId)
        }
        return ok(res, { url: auth.url, redirectUri: auth.redirectUri }, traceId)
      }

      if (mod === 'lending' && action === 'getEntries') {
        const sheetRaw =
          typeof req.query.sheetName === 'string'
            ? req.query.sheetName
            : typeof req.query.sheet === 'string'
              ? req.query.sheet
              : undefined
        const book = normalizeLendingSheetSlug(sheetRaw)
        const rows = await db
          .select()
          .from(lending)
          .where(and(whereOrgFilter(lending, budgetScope), eq(lending.sheetSlug, book)))
          .orderBy(desc(lending.date))
        return ok(
          res,
          rows.map((r) => ({
            id: r.id,
            date: String(r.date),
            name: r.name,
            amount: r.amount,
            type: r.type,
            description: r.description ?? '',
          })),
        )
      }

      if (mod === 'savings' && action === 'getEntries') {
        const rows = await db.select().from(savings).where(whereOrgFilter(savings, budgetScope)).orderBy(desc(savings.date))
        const acctLookup = await loadSavingsAccountLookup(db, scopeOrgId)
        return ok(
          res,
          rows.map((r) => {
            const accountStored = String(r.account ?? '')
            const toStored = r.toAccount ? String(r.toAccount) : undefined
            return {
              id: r.id,
              date: String(r.date),
              account: accountStored,
              accountName: savingsAccountDisplayName(acctLookup, accountStored),
              amount: r.amount,
              desc: r.description ?? '',
              type: r.type,
              toAccount: toStored,
              toAccountName: toStored ? savingsAccountDisplayName(acctLookup, toStored) : undefined,
              category: r.category ?? undefined,
            }
          }),
        )
      }

      if (mod === 'gold' && action === 'getEntries') {
        const rows = await db
          .select()
          .from(goldItems)
          .where(whereOrgFilter(goldItems, budgetScope))
          .orderBy(goldItems.name)
        return ok(
          res,
          rows.map((r) => {
            const wg = num(r.weightG)
            return {
              id: r.id,
              name: r.name,
              weight_g: wg,
              person_id: r.personId ?? null,
              location_id: r.locationId ?? null,
              jewel_loan_id: r.jewelLoanId ?? null,
              lend_id: r.lendId ?? null,
            }
          }),
        )
      }

      if (mod === 'otherInvestments' && action === 'getEntries') {
        const rows = await db.select().from(otherInvestments).where(whereOrgFilter(otherInvestments, budgetScope)).orderBy(otherInvestments.name)
        return ok(
          res,
          rows.map((r) => ({
            id: r.id,
            name: r.name,
            type: isOtherInvestmentType(r.type) ? r.type : 'other',
            area_sqft: r.areaSqft === null ? null : num(r.areaSqft),
            price: r.price === null ? null : num(r.price),
            current_value: r.currentValue === null ? null : num(r.currentValue),
            status: r.status === 'sold' ? 'sold' : 'active',
          })),
        )
      }

      if (mod === 'otherInvestments' && action === 'getTxns') {
        const rows = await db
          .select()
          .from(otherInvestmentTxns)
          .where(whereOrgFilter(otherInvestmentTxns, budgetScope))
          .orderBy(desc(otherInvestmentTxns.date))
        return ok(
          res,
          rows.map((r) => ({
            id: r.id,
            investment_id: r.investmentId,
            date: String(r.date),
            kind: r.kind,
            amount: num(r.amount),
            description: r.description ?? '',
          })),
        )
      }

      if (mod === 'gold' && action === 'getLends') {
        const rows = await db
          .select()
          .from(goldLends)
          .where(whereOrgFilter(goldLends, budgetScope))
          .orderBy(desc(goldLends.lentOn))
        return ok(
          res,
          rows.map((r) => ({
            id: r.id,
            lent_to: r.lentTo ?? '',
            purpose: r.purpose ?? '',
            amount: r.amount === null ? null : num(r.amount),
            lent_on: String(r.lentOn),
            expected_on: r.expectedOn ? String(r.expectedOn) : null,
            returned_on: r.returnedOn ? String(r.returnedOn) : null,
          })),
        )
      }

      if (mod === 'gold' && action === 'getResources') {
        const rawType = typeof req.query.type === 'string' ? req.query.type : undefined
        if (rawType !== undefined && !isGoldResourceType(rawType)) {
          return fail(res, 400, 'Resource type must be person or location', traceId)
        }
        const typeFilter = rawType
        const orgWhere = whereOrgFilter(goldResources, budgetScope)
        const rows = await db
          .select()
          .from(goldResources)
          .where(typeFilter ? and(orgWhere, eq(goldResources.type, typeFilter)) : orgWhere)
        return ok(
          res,
          rows.map((r) => ({
            id: r.id,
            type: r.type as 'person' | 'location',
            name: r.name,
            skip: r.skip,
            org_id: r.orgId ?? undefined,
          })),
        )
      }

      if (mod === 'gold' && action === 'getHistory') {
        const rows = await db.select().from(goldHistory).where(whereOrgFilter(goldHistory, budgetScope)).orderBy(desc(goldHistory.date))
        return ok(
          res,
          rows.map((r) => ({
            id: r.id,
            date: String(r.date),
            type: r.type as 'IN' | 'OUT',
            name: r.name,
            weight_g: num(r.weightG),
            note: r.note ?? undefined,
          })),
        )
      }

      if (mod === 'loans') {
        const typ = typeof req.query.type === 'string' ? req.query.type : ''
        if (action === 'getEntries' && typ === 'jewel') {
          const rows = await db.select().from(jewelLoans).where(whereOrgFilter(jewelLoans, budgetScope))
          return ok(
            res,
            rows.map((r) => ({
              id: r.id,
              name: r.name,
              bank: r.bank ?? '',
              principal: r.principal,
              rate: r.rate,
              start_date: String(r.startDate),
              end_date: r.endDate ? String(r.endDate) : '',
              paid_amount: r.paidAmount,
              status: r.status || 'Ongoing',
            })),
          )
        }
        if (action === 'getEntries' && typ === 'cash') {
          const rows = await db.select().from(cashLoans).where(whereOrgFilter(cashLoans, budgetScope))
          return ok(
            res,
            rows.map((r) => ({
              id: r.id,
              person_name: r.personName,
              amount_received: r.amountReceived,
              start_date: String(r.startDate),
              paid_amount: r.paidAmount,
              status: r.status || 'Ongoing',
            })),
          )
        }
        if (action === 'getEntries') {
          const rows = await db.select().from(emiLoans).where(whereOrgFilter(emiLoans, budgetScope))
          return ok(
            res,
            rows.map((r) => ({
              id: r.id,
              name: r.name,
              bank: r.bank ?? '',
              principal: r.principal,
              rate: r.rate,
              start_date: String(r.startDate),
              tenure_months: r.tenureMonths,
              emi_amount: r.emiAmount,
              paid_emis: r.paidEmis,
              status: r.status || 'Ongoing',
            })),
          )
        }
        if (action === 'getHistory' && typ === 'jewel') {
          const rows = await db
            .select()
            .from(jewelLoanRepayments)
            .where(whereOrgFilter(jewelLoanRepayments, budgetScope))
            .orderBy(desc(jewelLoanRepayments.date))
          return ok(
            res,
            rows.map((r) => ({
              id: r.id,
              loan_id: r.loanId,
              date: String(r.date),
              amount: r.amount,
              note: r.note ?? undefined,
            })),
          )
        }
        if (action === 'getHistory' && typ === 'emi') {
          const rows = await db
            .select()
            .from(emiLoanRepayments)
            .where(whereOrgFilter(emiLoanRepayments, budgetScope))
            .orderBy(desc(emiLoanRepayments.date))
          return ok(
            res,
            rows.map((r) => ({
              id: r.id,
              loan_id: r.loanId,
              date: String(r.date),
              amount: r.amount,
              note: r.note ?? undefined,
            })),
          )
        }
        if (action === 'getHistory' && typ === 'cash') {
          const rows = await db
            .select()
            .from(cashLoanRepayments)
            .where(whereOrgFilter(cashLoanRepayments, budgetScope))
            .orderBy(desc(cashLoanRepayments.date))
          return ok(
            res,
            rows.map((r) => ({
              id: r.id,
              loan_id: r.loanId,
              date: String(r.date),
              amount: r.amount,
              note: r.note ?? undefined,
            })),
          )
        }
      }


      /**
       * Insurance policies, read-only.
       *
       * The policy rows belong to the vault app; this endpoint exists so the
       * register can offer them in the ref picker and show a due date. The
       * projection is deliberately narrow — no policy number, no nominee, no
       * notes. The register needs a label and an amount, not the vault's
       * contents, and widening this is how a records app leaks into a money app.
       */
      if (mod === 'insurance' && action === 'getEntries') {
        const rows = await getInsurancePolicies(db, scopeOrgId)
        return ok(
          res,
          rows.map((r) => ({
            id: r.id,
            plan_name: r.planName,
            insurer: r.insurer,
            // Two family policies can share a plan name — "Activ One MAX" is
            // held once by each parent — so the picker needs the holder to tell
            // them apart. A name, not the uuid: fintracker has no persons list.
            holder: r.holder,
            policy_type: r.policyType,
            premium_amount: r.premium,
            premium_mode: r.premiumModeRaw,
            premium_mode_label: r.premiumModeLabel,
            status: r.status,
            next_due: r.nextDue ?? '',
            days_until_due: r.daysUntilDue,
            monthly_cost: r.monthlyCost,
          })),
          traceId,
        )
      }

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
          })),
          traceId,
        )
      }

      /**
       * Vault apps, read-only — name and logo only.
       *
       * `subscriptions.app_uuid` points at a `vault_apps` row, and the
       * subscriptions page has always called this to show which app a plan
       * belongs to. Until now there was no handler, so the call 400'd, the
       * error was swallowed by a `.catch(() => [])`, and the app-name column
       * was permanently blank while search by app name silently never matched.
       *
       * Hand-written projection rather than `select()` on purpose: the table
       * also holds `username_enc` and `password_enc`, and those must never
       * reach the register.
       */
      if (mod === 'vault' && action === 'getApps') {
        const rows = await db
          .select({
            id: vaultApps.id,
            appName: vaultApps.appName,
            appLink: vaultApps.appLink,
            logo: vaultApps.logo,
          })
          .from(vaultApps)
          .where(whereOrgFilter(vaultApps, budgetScope))
          .orderBy(desc(vaultApps.appName))
        return ok(
          res,
          rows.map((r) => ({
            app_uuid: r.id,
            app_name: r.appName,
            app_link: r.appLink ?? '',
            logo: r.logo ?? '',
          })),
          traceId,
        )
      }

      if (mod === 'subscriptions' && action === 'getCharges') {
        // Newest first: the only question anyone asks of this list is "when was
        // this last charged, and for how much".
        const rows = await db
          .select()
          .from(subscriptionCharges)
          .where(whereOrgFilter(subscriptionCharges, budgetScope))
          .orderBy(desc(subscriptionCharges.date))
        return ok(
          res,
          rows.map((r) => ({
            id: r.id,
            subscription_id: r.subscriptionId,
            date: String(r.date),
            // A number, not the raw `numeric` string, so callers can total it
            // without each re-coercing.
            amount: num(r.amount),
            note: r.note ?? undefined,
          })),
        )
      }

      if (mod === 'subscriptions' && action === 'getEntries') {
        const rows = await db
          .select()
          .from(subscriptions)
          .where(whereOrgFilter(subscriptions, budgetScope))
          .orderBy(desc(subscriptions.updatedAt))
        return ok(
          res,
          rows.map((r) => ({
            id: r.id,
            name: r.name,
            category: r.category ?? '',
            amount: r.amount,
            currency: r.currency,
            billing_cycle: r.billingCycle,
            start_date: String(r.startDate),
            end_date: r.endDate ? String(r.endDate) : '',
            autopay: Boolean(r.autopay),
            status: r.status,
            payment_method: r.paymentMethod ?? '',
            app_uuid: r.appUuid ?? undefined,
            notes: r.notes ?? '',
            updated_at: r.updatedAt.toISOString(),
          })),
        )
      }

      if (mod === 'stocks' && action === 'getHoldings') {
        const rows = await db.select().from(stocks).where(whereOrgFilter(stocks, budgetScope))
        return ok(
          res,
          rows.map((r) => ({
            providerSlug: r.providerSlug ?? '',
            symbol: r.symbol,
            company: r.company ?? '',
            isin: r.isin ?? '',
            qty: num(r.qty),
            avgPrice: num(r.avgPrice),
            lastPrice: num(r.lastPrice),
            pnl: num(r.pnl),
            dayChangePct: num(r.dayChangePct),
            synced: r.syncedAt ? r.syncedAt.toISOString() : '',
          })),
        )
      }

      if (mod === 'mutualfunds' && action === 'getHoldings') {
        const rows = await db.select().from(mutualFunds).where(whereOrgFilter(mutualFunds, budgetScope))
        return ok(
          res,
          rows.map((r) => {
            const units = num(r.units)
            const purchased = num(r.purchased)
            const currentValue = num(r.currentValue)
            const storedAvg = num(r.avgPrice)
            const storedLast = num(r.lastPrice)
            const avgPrice = storedAvg > 0 ? storedAvg : units > 0 ? purchased / units : 0
            const lastPrice = storedLast > 0 ? storedLast : units > 0 ? currentValue / units : 0
            const name = r.fundName
            return {
              providerSlug: r.providerSlug ?? '',
              symbol: r.instrumentKey || r.schemeCode || r.folioNo || name.slice(0, 12),
              company: name,
              isin: r.instrumentKey ?? '',
              qty: units,
              avgPrice,
              lastPrice,
              pnl: num(r.profitLoss),
              dayChangePct: 0,
              synced: r.syncedAt ? r.syncedAt.toISOString() : '',
              folioNo: r.folioNo ?? '',
              instrumentKey: r.instrumentKey ?? '',
              lastPriceDate: r.lastPriceDate ?? '',
              pledgedQuantity: num(r.pledgedQuantity),
            }
          }),
        )
      }

      if (action === 'exportData') {
        // Everything FinTracker holds for the active org, as stored, so the
        // owner has a copy that does not depend on this app or this database.
        // Read-only, and every table is filtered to the resolved org — never
        // the session's raw value. Insurance policies are the vault's and are
        // left to it; their premiums mirrored from here are included.
        const scoped = <T extends { orgId: unknown }>(table: T) => whereOrgFilter(table, budgetScope)
        const [
          txnRows,
          budgetRows,
          sourceRows,
          lendingRows,
          jewelLoanRows,
          jewelRepayRows,
          cashLoanRows,
          cashRepayRows,
          emiLoanRows,
          emiRepayRows,
          savingsRows,
          goldItemRows,
          goldLendRows,
          goldResourceRows,
          goldHistoryRows,
          subscriptionRows,
          chargeRows,
          otherInvRows,
          otherInvTxnRows,
          stockRows,
          fundRows,
          premiumRows,
          settingsBlob,
        ] = await Promise.all([
          db.select().from(transactions).where(scoped(transactions)).orderBy(transactions.date, transactions.id),
          db.select().from(budget).where(budgetRowsBaseWhere(budgetScope)),
          db.select().from(paymentSources).where(scoped(paymentSources)),
          db.select().from(lending).where(scoped(lending)).orderBy(lending.date),
          db.select().from(jewelLoans).where(scoped(jewelLoans)),
          db.select().from(jewelLoanRepayments).where(scoped(jewelLoanRepayments)),
          db.select().from(cashLoans).where(scoped(cashLoans)),
          db.select().from(cashLoanRepayments).where(scoped(cashLoanRepayments)),
          db.select().from(emiLoans).where(scoped(emiLoans)),
          db.select().from(emiLoanRepayments).where(scoped(emiLoanRepayments)),
          db.select().from(savings).where(scoped(savings)).orderBy(savings.date),
          db.select().from(goldItems).where(scoped(goldItems)),
          db.select().from(goldLends).where(scoped(goldLends)),
          db.select().from(goldResources).where(scoped(goldResources)),
          db.select().from(goldHistory).where(scoped(goldHistory)),
          db.select().from(subscriptions).where(scoped(subscriptions)),
          db.select().from(subscriptionCharges).where(scoped(subscriptionCharges)),
          db.select().from(otherInvestments).where(scoped(otherInvestments)),
          db.select().from(otherInvestmentTxns).where(scoped(otherInvestmentTxns)),
          db.select().from(stocks).where(scoped(stocks)),
          db.select().from(mutualFunds).where(scoped(mutualFunds)),
          db.select().from(insurancePremiums).where(scoped(insurancePremiums)),
          loadFintrackerSettingsJson(db, em, budgetScope),
        ])
        // Only the keys FinTracker itself reads and writes; the org blob can
        // carry other apps' settings.
        const settingsOut: Record<string, unknown> = {}
        for (const k of [
          'goldRate',
          'goldRateUpdatedAt',
          'usdToInr',
          'currency',
          'roundOff',
          'openingBal',
          'fintracker',
          'loansSpreadsheetId',
          'emiSheetName',
          'expensesSheetId',
          'assetsSheetId',
        ]) {
          if (settingsBlob[k] !== undefined) settingsOut[k] = settingsBlob[k]
        }
        const [org] = await db
          .select({ id: organizations.id, name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, budgetScope.orgId))
          .limit(1)
        return ok(
          res,
          {
            format: 'fintracker-export',
            version: 1,
            exportedAt: new Date().toISOString(),
            org: org ?? { id: budgetScope.orgId, name: '' },
            counts: {
              transactions: txnRows.length,
              budget: budgetRows.length,
              paymentSources: sourceRows.length,
              lending: lendingRows.length,
              loans: jewelLoanRows.length + cashLoanRows.length + emiLoanRows.length,
              loanRepayments: jewelRepayRows.length + cashRepayRows.length + emiRepayRows.length,
              savings: savingsRows.length,
              gold: goldItemRows.length,
              subscriptions: subscriptionRows.length,
              subscriptionCharges: chargeRows.length,
              otherInvestments: otherInvRows.length,
            },
            settings: settingsOut,
            transactions: txnRows,
            budget: budgetRows,
            paymentSources: sourceRows,
            lending: lendingRows,
            loans: {
              jewel: jewelLoanRows,
              jewelRepayments: jewelRepayRows,
              cash: cashLoanRows,
              cashRepayments: cashRepayRows,
              emi: emiLoanRows,
              emiRepayments: emiRepayRows,
            },
            savings: savingsRows,
            gold: {
              items: goldItemRows,
              lends: goldLendRows,
              resources: goldResourceRows,
              history: goldHistoryRows,
            },
            subscriptions: subscriptionRows,
            subscriptionCharges: chargeRows,
            otherInvestments: otherInvRows,
            otherInvestmentTxns: otherInvTxnRows,
            stocks: stockRows,
            mutualFunds: fundRows,
            insurancePremiums: premiumRows,
          },
          traceId,
        )
      }

      if (action === 'init') {
        const settingsBlob = await loadFintrackerSettingsJson(db, em, budgetScope)
        const initPrefs = parseFintrackerPrefs(settingsBlob)
        const months = await computeMonths(db, budgetScope)
        const mq = typeof req.query.month === 'string' ? req.query.month : ''
        const yq = typeof req.query.year === 'string' ? req.query.year : ''
        let budgetMonthKey: string
        if (mq && yq) {
          try {
            budgetMonthKey = monthYearKey(mq, yq)
          } catch {
            const c = currentMonthYear(initPrefs)
            budgetMonthKey = monthYearKey(c.month, c.year)
          }
        } else {
          const c = currentMonthYear(initPrefs)
          budgetMonthKey = monthYearKey(c.month, c.year)
        }
        const bud = await loadMergedBudgetForMonth(db, budgetScope, budgetMonthKey)
        const fintracker = initPrefs
        const currency = (settingsBlob && typeof settingsBlob === 'object' && (settingsBlob as Record<string, unknown>).currency) || 'INR'
        const roundOff = (settingsBlob && typeof settingsBlob === 'object' && (settingsBlob as Record<string, unknown>).roundOff !== false) !== false
        return ok(
          res,
          {
            months,
            budget: bud,
            openingBal: readOpeningBal(settingsBlob),
            fintracker,
            currency,
            roundOff,
          },
          traceId,
        )
      }

      if (action === 'getData') {
        const month = typeof req.query.month === 'string' ? req.query.month : ''
        const year = typeof req.query.year === 'string' ? req.query.year : ''
        if (!month || !year) return fail(res, 400, 'month and year are required', traceId)
        // Filter on the stored cycle label, not on a date window recomputed from
        // the live anchor day.
        //
        // Budgets have always been keyed by this label while transactions were
        // matched by date, so the two halves of the same screen could disagree
        // about which rows a cycle holds — and changing the anchor re-sliced
        // every past cycle, losing the states they were filed under. One key for
        // both ends that: past cycles keep the rows they were filed with, and
        // only future entries follow a new anchor.
        let my: string
        try {
          my = monthYearKey(month, year)
        } catch {
          return fail(res, 400, 'Invalid month or year', traceId)
        }
        const rows = await db
          .select()
          .from(transactions)
          .where(and(whereOrgFilter(transactions, budgetScope), eq(transactions.monthYear, my)))
          .orderBy(desc(transactions.date), desc(transactions.id))
        return ok(res, rows.map(rowFromDb), traceId)
      }

      // Search every cycle, not just the one on screen. Read-only and scoped to
      // the org like getData; capped, newest first. Matches the text fields
      // as a substring and, when the query is a number, the amount exactly.
      if (action === 'searchTxns') {
        const q = typeof req.query.q === 'string' ? req.query.q.trim().replace(/\s+/g, ' ') : ''
        if (q.length < 2) return ok(res, [], traceId)
        if (q.length > 100) return fail(res, 400, 'Search is too long', traceId)
        // `%` and `_` are wildcards in ILIKE; a search for "50%" means the text.
        const pat = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
        const amount = parseTxnAmount(q)
        const match = or(
          ilike(transactions.description, pat),
          ilike(transactions.category, pat),
          ilike(transactions.mode, pat),
          ilike(transactions.notes, pat),
          ilike(transactions.transferTo, pat),
          ...(amount !== null ? [eq(transactions.amount, String(amount))] : []),
        )
        const rows = await db
          .select()
          .from(transactions)
          .where(and(whereOrgFilter(transactions, budgetScope), match))
          .orderBy(desc(transactions.date), desc(transactions.id))
          .limit(SEARCH_LIMIT)
        return ok(
          res,
          rows.map((r) => ({ ...rowFromDb(r), monthYear: r.monthYear ?? '' })),
          traceId,
        )
      }

      if (action === 'summary') {
        const settingsBlob = await loadFintrackerSettingsJson(db, em, budgetScope)
        const prefs = parseFintrackerPrefs(settingsBlob)
        const cur = currentMonthYear(prefs)
        const month = typeof req.query.month === 'string' && req.query.month ? req.query.month : cur.month
        const year = typeof req.query.year === 'string' && req.query.year ? req.query.year : cur.year
        const monthsBack = Math.min(Math.max(parseInt(String(req.query.months ?? '6'), 10) || 6, 2), 24)

        const ranges = buildCycleRanges(month, year, prefs, monthsBack)
        if (!ranges.length) return fail(res, 400, 'Invalid month or year', traceId)
        const currentRange = ranges[ranges.length - 1]

        const blob = settingsBlob as Record<string, string | number | boolean | null | undefined>
        const goldRate = num(blob.goldRate)
        const usdToInr = num(blob.usdToInr) || DEFAULT_USD_TO_INR

        const orgId = scopeOrgId
        const [trend, income, netWorth, committed, loans, budgetRows, accounts, lendingOut] = await Promise.all([
          getIncomeExpenseTrend(db, orgId, ranges, prefs.nonSpendCategories ?? []),
          getDerivedMonthlyIncome(db, orgId, ranges.slice(0, -1)),
          getNetWorth(db, orgId, { goldRatePerGram: goldRate }),
          // Renewal countdowns are in calendar days; count them from India's
          // today, not the server's UTC one.
          getCommittedMonthlyOutflow(db, orgId, { usdToInr, today: istNow() }),
          getLoanOutstanding(db, orgId),
          loadMergedBudgetForMonth(db, budgetScope, currentRange.key),
          // Opening balances live in this settings blob keyed by account name,
          // not in a table, so the query takes them from here.
          getAccountBalances(db, orgId, { openingBal: readOpeningBal(settingsBlob) }),
          getLendingOutstanding(db, orgId),
        ])

        // Vault ID documents (passport, licence…) expiring within 60 days or
        // already expired, as non-money "Coming up" rows. Only for an org that
        // has the vault app; type, person and date only — never the number.
        // A failure here must not take the dashboard down with it.
        let documentsExpiring: Awaited<ReturnType<typeof getExpiringDocuments>> = []
        try {
          const [orgApps] = orgId
            ? await db.select({ apps: organizations.enabledApps }).from(organizations).where(eq(organizations.id, orgId)).limit(1)
            : []
          const apps = Array.isArray(orgApps?.apps) ? (orgApps.apps as unknown[]) : []
          if (apps.includes('vault')) {
            documentsExpiring = await getExpiringDocuments(db, orgId, { withinDays: 60 })
          }
        } catch (e) {
          console.warn('[dashboard] document expiry read failed', e)
        }

        const thisCycle = trend[trend.length - 1] ?? { income: 0, expense: 0, savings: 0, net: 0, key: currentRange.key }
        const spentThisCycle = thisCycle.expense + thisCycle.savings
        const totalBudget = budgetRows.reduce((sum, b) => sum + b.amount, 0)

        /** How far through the current cycle we are, 0..1 — the basis for pace warnings. */
        const startMs = new Date(currentRange.start).getTime()
        const endMs = new Date(currentRange.end).getTime()
        const nowMs = Date.now()
        const cycleProgress = endMs > startMs
          ? Math.min(Math.max((nowMs - startMs) / (endMs - startMs), 0), 1)
          : 1

        const surplus = income.surplus
        const payoff = planPayoff(
          loans.map(l => ({ ...l })),
          Math.max(surplus, 0),
          'avalanche',
        )
        const twelveMonth = closeAllWithin(loans, 12, Math.max(surplus, 0))

        const suggestions: { tone: 'green' | 'amber' | 'red' | 'navy'; title: string; detail: string }[] = []

        if (totalBudget > 0 && cycleProgress > 0.15) {
          const spendRatio = spentThisCycle / totalBudget
          if (spendRatio > 1) {
            suggestions.push({
              tone: 'red',
              title: 'Over budget',
              detail: `Spent ${Math.round(spendRatio * 100)}% of budget with ${Math.round((1 - cycleProgress) * 100)}% of the cycle left.`,
            })
          } else if (spendRatio > cycleProgress + 0.15) {
            suggestions.push({
              tone: 'amber',
              title: 'Spending ahead of pace',
              detail: `${Math.round(spendRatio * 100)}% of budget used but only ${Math.round(cycleProgress * 100)}% through the cycle.`,
            })
          }
        }

        if (income.sampleMonths >= 2 && spentThisCycle > income.avgExpense * 1.2 && income.avgExpense > 0) {
          const over = Math.round(((spentThisCycle / income.avgExpense) - 1) * 100)
          suggestions.push({
            tone: 'amber',
            title: 'Above your usual spend',
            detail: `This cycle is ${over}% above your ${income.sampleMonths}-month average.`,
          })
        }

        const soon = committed.upcomingRenewals.filter(r => r.daysLeft <= 7)
        if (soon.length) {
          const sum = soon.reduce((a, r) => a + r.amount, 0)
          suggestions.push({
            tone: 'navy',
            title: `${soon.length} renewal${soon.length > 1 ? 's' : ''} within 7 days`,
            detail: `${soon.map(r => r.name).join(', ')} — ${Math.round(sum)} total.`,
          })
        }

        if (loans.length && surplus > 0) {
          const first = payoff[0]
          if (first && Number.isFinite(first.closesInMonths)) {
            suggestions.push({
              tone: 'green',
              title: `Target ${first.name} first`,
              detail: `Highest rate at ${first.annualRate}%. At your current surplus it closes in about ${first.closesInMonths} months.`,
            })
          }
          if (twelveMonth.feasible) {
            suggestions.push({
              tone: 'green',
              title: 'All loans closable within 12 months',
              detail: `Needs ${Math.round(twelveMonth.requiredMonthly)}/month; you have about ${Math.round(twelveMonth.availableMonthly)}.`,
            })
          } else if (twelveMonth.shortfall > 0) {
            suggestions.push({
              tone: 'navy',
              title: 'A 12-month close needs more room',
              detail: `Short by about ${Math.round(twelveMonth.shortfall)}/month. Ask the analysis MCP for a payoff plan.`,
            })
          }
        }

        if (surplus < 0 && income.sampleMonths >= 2) {
          suggestions.push({
            tone: 'red',
            title: 'Spending exceeds income',
            detail: `Averaging ${Math.round(Math.abs(surplus))}/month more than you earn over ${income.sampleMonths} months.`,
          })
        }

        return ok(
          res,
          {
            monthKey: currentRange.key,
            cycle: { start: currentRange.start, end: currentRange.end, progress: cycleProgress },
            trend,
            thisCycle,
            income,
            netWorth,
            committed,
            budget: { total: totalBudget, spent: spentThisCycle },
            accounts,
            loans,
            lending: lendingOut,
            payoff,
            twelveMonth,
            suggestions,
            documentsExpiring,
          },
          traceId,
        )
      }

      return fail(res, 400, `Unknown GET action: ${mod ? `${mod}/` : ''}${action}`, traceId)
    }

    if (req.method === 'POST') {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {}
      const action = typeof body.action === 'string' ? body.action : ''
      const mod = typeof body.module === 'string' ? body.module : ''

      if (mod === 'settings' && action === 'save') {
        const prev = await loadFintrackerSettingsJson(db, em, budgetScope)
        const patch: Record<string, unknown> = {}
        for (const k of ['goldRate', 'usdToInr', 'loansSpreadsheetId', 'emiSheetName', 'expensesSheetId', 'assetsSheetId', 'currency', 'roundOff']) {
          if (body[k] !== undefined) patch[k] = body[k]
        }
        // When the rate was last confirmed, so a gold value can say how old it
        // is. Stamped here rather than trusted from the client: any save of the
        // rate (even an unchanged one) means "this is today's rate".
        if (patch.goldRate !== undefined) {
          const sent = typeof body.goldRateUpdatedAt === 'string' ? Date.parse(body.goldRateUpdatedAt) : NaN
          patch.goldRateUpdatedAt = Number.isFinite(sent) && sent <= Date.now() + 60_000
            ? new Date(sent).toISOString()
            : new Date().toISOString()
        }
        if (body.fintracker !== undefined && body.fintracker !== null && typeof body.fintracker === 'object') {
          const prevFt =
            prev.fintracker && typeof prev.fintracker === 'object' && !Array.isArray(prev.fintracker)
              ? (prev.fintracker as Record<string, unknown>)
              : {}
          patch.fintracker = { ...prevFt, ...(body.fintracker as Record<string, unknown>) }
        }
        await mergeFintrackerSettings(db, em, budgetScope, patch)
        return ok(res, true, traceId)
      }

      if ((mod === 'integrations' || mod === 'stocks') && (action === 'resetAuth' || action === 'disconnect')) {
        const provider =
          typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : 'upstox'
        const orgId = await requireOrgIdForIntegrations(em, session.activeOrgId)
        if (!orgId) return fail(res, 400, 'Organization required for integrations', traceId)
        await disconnectOrgIntegration(orgId, provider)
        return ok(res, true, traceId)
      }

      if (mod === 'integrations' && action === 'syncPortfolio') {
        const orgId = await requireOrgIdForIntegrations(em, session.activeOrgId)
        if (!orgId) return fail(res, 401, 'REAUTH_REQUIRED', traceId)
        try {
          const result = await syncOrgPortfolioFromIntegrations(orgId)
          return ok(res, result, traceId)
        } catch (e) {
          const code = e && typeof e === 'object' && 'code' in e ? String((e as { code?: string }).code) : ''
          if (code === 'TOKEN_EXPIRED' || code === 'REAUTH_REQUIRED') {
            return fail(res, 401, code, traceId)
          }
          console.error('[fintracker /api] sync failed', traceId, e)
          return fail(res, 502, publicError(e, 'Sync failed — try again, or reconnect in Settings → Integrations.'), traceId)
        }
      }

      if (mod === 'stocks' && action === 'sync') {
        const orgId = await requireOrgIdForIntegrations(em, session.activeOrgId)
        if (!orgId) return fail(res, 401, 'REAUTH_REQUIRED', traceId)
        try {
          const result = await syncOrgStocksFromIntegrations(orgId)
          return ok(res, result, traceId)
        } catch (e) {
          const code = e && typeof e === 'object' && 'code' in e ? String((e as { code?: string }).code) : ''
          if (code === 'TOKEN_EXPIRED' || code === 'REAUTH_REQUIRED') {
            return fail(res, 401, code, traceId)
          }
          console.error('[fintracker /api] sync failed', traceId, e)
          return fail(res, 502, publicError(e, 'Sync failed — try again, or reconnect in Settings → Integrations.'), traceId)
        }
      }

      if (mod === 'mutualfunds' && action === 'sync') {
        const orgId = await requireOrgIdForIntegrations(em, session.activeOrgId)
        if (!orgId) return fail(res, 401, 'REAUTH_REQUIRED', traceId)
        try {
          const result = await syncOrgMutualFundsFromIntegrations(orgId)
          return ok(res, result, traceId)
        } catch (e) {
          const code = e && typeof e === 'object' && 'code' in e ? String((e as { code?: string }).code) : ''
          if (code === 'TOKEN_EXPIRED' || code === 'REAUTH_REQUIRED') {
            return fail(res, 401, code, traceId)
          }
          console.error('[fintracker /api] sync failed', traceId, e)
          return fail(res, 502, publicError(e, 'Sync failed — try again, or reconnect in Settings → Integrations.'), traceId)
        }
      }

      if (mod === 'lending') {
        const book = normalizeLendingSheetSlug(body.sheetName ?? body.sheet)
        if (action === 'addEntry') {
          const name = reqText(body.name)
          if (!name) return fail(res, 400, 'Person name is required', traceId)
          const amount = moneyAmount(body.amount)
          if (!amount) return fail(res, 400, 'Amount must be a number greater than 0', traceId)
          const type = lendingType(body.type ?? 'LEND')
          if (!type) return fail(res, 400, 'Type must be LEND or RECEIVED', traceId)
          const dateStr =
            body.date === undefined ? istIsoDate() : strictIsoDate(body.date)
          if (!dateStr) return fail(res, 400, 'Date must be yyyy-mm-dd', traceId)

          const id = crypto.randomUUID()
          await db.insert(lending).values({
            id,
            orgId: scopeOrgId,
            sheetSlug: book,
            date: dateStr,
            name,
            amount,
            type,
            description: reqText(body.description),
          })
          return ok(res, id, traceId)
        }
        if (action === 'updateEntry') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          if (transactionIdFromMirrorId(id)) return fail(res, 409, MIRROR_READONLY_MESSAGE, traceId)

          // Each field is optional, but a field that IS supplied must be valid —
          // otherwise a bad value silently became `undefined` and the update
          // reported success having changed nothing.
          const patch: Partial<typeof lending.$inferInsert> = {}
          if (body.date !== undefined) {
            const d = strictIsoDate(body.date)
            if (!d) return fail(res, 400, 'Date must be yyyy-mm-dd', traceId)
            patch.date = d
          }
          if (body.name !== undefined) {
            const n = reqText(body.name)
            if (!n) return fail(res, 400, 'Person name is required', traceId)
            patch.name = n
          }
          if (body.amount !== undefined) {
            const a = moneyAmount(body.amount)
            if (!a) return fail(res, 400, 'Amount must be a number greater than 0', traceId)
            patch.amount = a
          }
          if (body.type !== undefined) {
            const t = lendingType(body.type)
            if (!t) return fail(res, 400, 'Type must be LEND or RECEIVED', traceId)
            patch.type = t
          }
          // `null` clears the note; previously only '' worked and `null` was a no-op.
          if (body.description !== undefined) patch.description = reqText(body.description)

          if (Object.keys(patch).length === 0) return ok(res, true, traceId)

          const updated = await db
            .update(lending)
            .set(patch)
            .where(and(whereOrgFilter(lending, budgetScope), eq(lending.id, id), eq(lending.sheetSlug, book)))
            .returning({ id: lending.id })
          if (!updated.length) return fail(res, 404, 'Lending entry not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'deleteEntry') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          const removed = await db
            .delete(lending)
            .where(and(whereOrgFilter(lending, budgetScope), eq(lending.id, id), eq(lending.sheetSlug, book)))
            .returning({ id: lending.id })
          if (!removed.length) return fail(res, 404, 'Lending entry not found', traceId)
          // Deleting a mirrored row unlinks the transaction that made it.
          // Without this the row returns on that transaction's next save.
          await unlinkMirrorSource(db, budgetScope, id)
          return ok(res, true, traceId)
        }
      }

      if (mod === 'savings') {
        if (action === 'addEntry' || action === 'updateEntry') {
          const acctLookup = await loadSavingsAccountLookup(db, scopeOrgId)
          const accountRaw = typeof body.account === 'string' ? body.account : ''
          const accountId = resolveSavingsAccountId(acctLookup, accountRaw)
          if (!accountId) return fail(res, 400, 'Invalid account', traceId)

          const typeStr = String(body.type ?? '').trim()
          const isTransfer = typeStr.toUpperCase() === 'TRANSFER'
          let toAccountId: string | null = null
          if (isTransfer) {
            const toRaw = typeof body.toAccount === 'string' ? body.toAccount : ''
            toAccountId = resolveSavingsAccountId(acctLookup, toRaw)
            if (!toAccountId) return fail(res, 400, 'Invalid to account', traceId)
          }

          if (action === 'addEntry') {
            // Time-ordered (UUIDv7), so same-day entries list newest-added first.
            const id = newClientId()
            const dateStr = typeof body.date === 'string' ? body.date : istIsoDate()
            await db.insert(savings).values({
              id,
              orgId: scopeOrgId,
              date: dateStr,
              account: accountId,
              amount: String(num(body.amount as string | number)),
              description: typeof body.desc === 'string' ? body.desc : typeof body.description === 'string' ? body.description : null,
              type: typeStr,
              toAccount: toAccountId,
              category: typeof body.category === 'string' ? body.category : null,
            })
            return ok(res, id, traceId)
          }

          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          if (transactionIdFromMirrorId(id)) return fail(res, 409, MIRROR_READONLY_MESSAGE, traceId)
          await db
            .update(savings)
            .set({
              date: typeof body.date === 'string' ? body.date : undefined,
              account: accountId,
              amount: body.amount !== undefined ? String(num(body.amount as string | number)) : undefined,
              description:
                typeof body.desc === 'string'
                  ? body.desc
                  : typeof body.description === 'string'
                    ? body.description
                    : undefined,
              type: typeStr ? typeStr : undefined,
              toAccount: toAccountId,
              category: typeof body.category === 'string' ? body.category : undefined,
            })
            .where(and(whereOrgFilter(savings, budgetScope), eq(savings.id, id)))
          return ok(res, true, traceId)
        }
        if (action === 'deleteEntry') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          await db.delete(savings).where(and(whereOrgFilter(savings, budgetScope), eq(savings.id, id)))
          // Deleting a mirrored row unlinks the transaction that made it.
          // Without this the row returns on that transaction's next save.
          await unlinkMirrorSource(db, budgetScope, id)
          return ok(res, true, traceId)
        }
      }

      if (mod === 'otherInvestments') {
        // Optional money/area fields: absent = unchanged, '' or null = clear,
        // anything else must be a positive number that fits numeric(12,2).
        const optionalPositive = (v: unknown): { ok: true; value: string | null | undefined } | { ok: false } => {
          if (v === undefined) return { ok: true, value: undefined }
          if (v === null || v === '') return { ok: true, value: null }
          const parsed = moneyAmount(v)
          return parsed ? { ok: true, value: parsed } : { ok: false }
        }

        if (action === 'addInvestment' || action === 'updateInvestment') {
          const isUpdate = action === 'updateInvestment'
          const id = isUpdate ? (typeof body.id === 'string' ? body.id : '') : crypto.randomUUID()
          if (isUpdate && !id) return fail(res, 400, 'Missing id', traceId)

          let name: string | undefined
          if (!isUpdate || body.name !== undefined) {
            const parsed = reqText(body.name)
            if (!parsed) return fail(res, 400, 'Name is required', traceId)
            name = parsed
          }
          const area = optionalPositive(body.area_sqft)
          if (!area.ok) return fail(res, 400, 'Area must be a number greater than 0', traceId)
          const price = optionalPositive(body.price)
          if (!price.ok) return fail(res, 400, 'Agreed price must be a number greater than 0', traceId)
          const value = optionalPositive(body.current_value)
          if (!value.ok) return fail(res, 400, 'Current value must be a number greater than 0', traceId)
          let type: string | undefined
          if (!isUpdate || body.type !== undefined) {
            const raw = body.type === undefined ? 'land' : body.type
            if (!isOtherInvestmentType(raw)) return fail(res, 400, 'Unknown investment type', traceId)
            type = raw
          }
          let status: string | undefined
          if (!isUpdate || body.status !== undefined) {
            const raw = body.status === undefined ? 'active' : body.status
            if (raw !== 'active' && raw !== 'sold') return fail(res, 400, 'Status must be active or sold', traceId)
            status = raw
          }

          if (!isUpdate) {
            await db.insert(otherInvestments).values({
              orgId: scopeOrgId,
              id,
              name: name as string,
              type: type as string,
              areaSqft: area.value ?? null,
              price: price.value ?? null,
              currentValue: value.value ?? null,
              status: status as string,
            })
            return ok(res, id, traceId)
          }
          const patch = { name, type, areaSqft: area.value, price: price.value, currentValue: value.value, status }
          if (!Object.values(patch).some((v) => v !== undefined)) return ok(res, true, traceId)
          const updated = await db
            .update(otherInvestments)
            .set(patch)
            .where(and(whereOrgFilter(otherInvestments, budgetScope), eq(otherInvestments.id, id)))
            .returning({ id: otherInvestments.id })
          if (!updated.length) return fail(res, 404, 'Investment not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'deleteInvestment') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          // No FK: the ledger goes with the investment, or it'd be orphaned rows nothing shows.
          const removed = await db.transaction(async (tx) => {
            await tx.delete(otherInvestmentTxns).where(and(whereOrgFilter(otherInvestmentTxns, budgetScope), eq(otherInvestmentTxns.investmentId, id)))
            return tx
              .delete(otherInvestments)
              .where(and(whereOrgFilter(otherInvestments, budgetScope), eq(otherInvestments.id, id)))
              .returning({ id: otherInvestments.id })
          })
          if (!removed.length) return fail(res, 404, 'Investment not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'addTxn' || action === 'updateTxn') {
          const isUpdate = action === 'updateTxn'
          const id = isUpdate ? (typeof body.id === 'string' ? body.id : '') : crypto.randomUUID()
          if (isUpdate && !id) return fail(res, 400, 'Missing id', traceId)

          let investmentId: string | undefined
          if (!isUpdate || body.investment_id !== undefined) {
            const raw = typeof body.investment_id === 'string' ? body.investment_id : ''
            const owner = raw
              ? await db
                  .select({ id: otherInvestments.id })
                  .from(otherInvestments)
                  .where(and(whereOrgFilter(otherInvestments, budgetScope), eq(otherInvestments.id, raw)))
              : []
            if (!owner.length) return fail(res, 400, 'Pick an investment', traceId)
            investmentId = raw
          }
          let date: string | undefined
          if (!isUpdate || body.date !== undefined) {
            const parsed = strictIsoDate(body.date)
            if (!parsed) return fail(res, 400, 'Date must be YYYY-MM-DD', traceId)
            date = parsed
          }
          let kind: string | undefined
          if (!isUpdate || body.kind !== undefined) {
            if (body.kind !== 'paid' && body.kind !== 'expense' && body.kind !== 'received') {
              return fail(res, 400, 'Type must be paid, expense or received', traceId)
            }
            kind = body.kind
          }
          let amount: string | undefined
          if (!isUpdate || body.amount !== undefined) {
            const parsed = moneyAmount(body.amount)
            if (!parsed) return fail(res, 400, 'Amount must be a number greater than 0', traceId)
            amount = parsed
          }
          const description = body.description !== undefined ? reqText(body.description) : undefined

          if (!isUpdate) {
            await db.insert(otherInvestmentTxns).values({
              orgId: scopeOrgId,
              id,
              investmentId: investmentId as string,
              date: date as string,
              kind: kind as string,
              amount: amount as string,
              description: description ?? null,
            })
            return ok(res, id, traceId)
          }
          const patch = { investmentId, date, kind, amount, description }
          if (!Object.values(patch).some((v) => v !== undefined)) return ok(res, true, traceId)
          const updated = await db
            .update(otherInvestmentTxns)
            .set(patch)
            .where(and(whereOrgFilter(otherInvestmentTxns, budgetScope), eq(otherInvestmentTxns.id, id)))
            .returning({ id: otherInvestmentTxns.id })
          if (!updated.length) return fail(res, 404, 'Transaction not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'deleteTxn') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          const removed = await db
            .delete(otherInvestmentTxns)
            .where(and(whereOrgFilter(otherInvestmentTxns, budgetScope), eq(otherInvestmentTxns.id, id)))
            .returning({ id: otherInvestmentTxns.id })
          if (!removed.length) return fail(res, 404, 'Transaction not found', traceId)
          return ok(res, true, traceId)
        }
      }

      if (mod === 'gold') {
        if (action === 'addEntry' || action === 'updateEntry') {
          const isUpdate = action === 'updateEntry'
          const id = isUpdate ? (typeof body.id === 'string' ? body.id : '') : crypto.randomUUID()
          if (isUpdate && !id) return fail(res, 400, 'Missing id', traceId)

          // On update only validate fields actually present: the action is a
          // partial update, and `null` explicitly clears a link.
          const nameGiven = !isUpdate || body.name !== undefined
          const weightGiven = !isUpdate || body.weight_g !== undefined

          let name: string | undefined
          if (nameGiven) {
            const parsed = reqText(body.name)
            if (!parsed) return fail(res, 400, 'Item name is required', traceId)
            name = parsed
          }

          let weightG: string | undefined
          if (weightGiven) {
            const parsed = goldWeight(body.weight_g)
            if (!parsed) return fail(res, 400, 'Weight must be a number greater than 0', traceId)
            weightG = parsed
          }

          // Resolve person/location against this org's resources. A stale link
          // stored on the row stays editable — only an incoming value is checked.
          let personId: string | null | undefined
          let locationId: string | null | undefined
          if (body.person_id !== undefined || body.location_id !== undefined) {
            const lookup = await loadGoldResourceLookup(db, scopeOrgId)
            if (body.person_id !== undefined) {
              if (body.person_id === null || body.person_id === '') personId = null
              else {
                personId = resolveGoldResourceId(lookup, body.person_id, 'person')
                if (!personId) return fail(res, 400, 'Invalid person', traceId)
              }
            }
            if (body.location_id !== undefined) {
              if (body.location_id === null || body.location_id === '') locationId = null
              else {
                locationId = resolveGoldResourceId(lookup, body.location_id, 'location')
                if (!locationId) return fail(res, 400, 'Invalid location', traceId)
              }
            }
          }

          // Status is sent as a kind plus the one id it needs; the other link is
          // cleared so an item is never both on our loan and with someone else.
          // Absent = unchanged, which is how the page keeps a link to a closed
          // loan or returned lend as the item's record.
          let jewelLoanId: string | null | undefined
          let lendId: string | null | undefined
          if (body.pledge_kind !== undefined) {
            const kind = body.pledge_kind
            if (!isGoldPledgeKind(kind)) return fail(res, 400, 'Status must be none, loan or lent', traceId)
            jewelLoanId = null
            lendId = null
            if (kind !== 'none') {
              const targets = await loadGoldPledgeTargets(db, scopeOrgId)
              if (kind === 'loan') {
                const loan = targets.loans.get(typeof body.jewel_loan_id === 'string' ? body.jewel_loan_id : '')
                if (!loan) return fail(res, 400, 'Pick the jewel loan this item is pledged under', traceId)
                if (!loan.open) return fail(res, 400, `Jewel loan "${loan.name}" is closed`, traceId)
                jewelLoanId = loan.id
              } else {
                const lend = targets.lends.get(typeof body.lend_id === 'string' ? body.lend_id : '')
                if (!lend) return fail(res, 400, 'Pick the lend this item went out with', traceId)
                if (!lend.open) return fail(res, 400, `"${lend.name}" is already marked returned`, traceId)
                lendId = lend.id
              }
            }
          }

          if (!isUpdate) {
            await db.insert(goldItems).values({
              orgId: scopeOrgId,
              id,
              name: name as string,
              weightG: weightG as string,
              personId: personId ?? null,
              locationId: locationId ?? null,
              jewelLoanId: jewelLoanId ?? null,
              lendId: lendId ?? null,
            })
            return ok(res, id, traceId)
          }

          const updated = await db
            .update(goldItems)
            .set({ name, weightG, personId, locationId, jewelLoanId, lendId })
            .where(and(whereOrgFilter(goldItems, budgetScope), eq(goldItems.id, id)))
            .returning({ id: goldItems.id })
          if (!updated.length) return fail(res, 404, 'Gold item not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'deleteEntry') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          const removed = await db
            .delete(goldItems)
            .where(and(whereOrgFilter(goldItems, budgetScope), eq(goldItems.id, id)))
            .returning({ id: goldItems.id })
          if (!removed.length) return fail(res, 404, 'Gold item not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'addResource' || action === 'updateResource') {
          const isUpdate = action === 'updateResource'
          const id = isUpdate ? (typeof body.id === 'string' ? body.id : '') : crypto.randomUUID()
          if (isUpdate && !id) return fail(res, 400, 'Missing id', traceId)

          let type: string | undefined
          if (!isUpdate || body.type !== undefined) {
            if (!isGoldResourceType(body.type)) {
              return fail(res, 400, 'Resource type must be person or location', traceId)
            }
            type = body.type
          }

          let name: string | undefined
          if (!isUpdate || body.name !== undefined) {
            const parsed = reqText(body.name)
            if (!parsed) return fail(res, 400, 'Name is required', traceId)
            name = parsed
          }

          if (!isUpdate) {
            await db.insert(goldResources).values({
              orgId: scopeOrgId,
              id,
              type: type as string,
              name: name as string,
              skip: body.skip === true,
            })
            return ok(res, id, traceId)
          }

          const updated = await db
            .update(goldResources)
            .set({ type, name, skip: body.skip !== undefined ? body.skip === true : undefined })
            .where(and(whereOrgFilter(goldResources, budgetScope), eq(goldResources.id, id)))
            .returning({ id: goldResources.id })
          if (!updated.length) return fail(res, 404, 'Resource not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'deleteResource') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          // There is no FK, so deleting a referenced resource would orphan gold
          // items — they'd keep their grams but vanish from the breakdowns.
          const inUse = await countGoldItemsUsingResource(db, scopeOrgId, id)
          if (inUse > 0) {
            return fail(
              res,
              409,
              `Still used by ${inUse} gold item${inUse === 1 ? '' : 's'}. Reassign them first.`,
              traceId,
            )
          }
          const removed = await db
            .delete(goldResources)
            .where(and(whereOrgFilter(goldResources, budgetScope), eq(goldResources.id, id)))
            .returning({ id: goldResources.id })
          if (!removed.length) return fail(res, 404, 'Resource not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'addLend' || action === 'updateLend') {
          const isUpdate = action === 'updateLend'
          const id = isUpdate ? (typeof body.id === 'string' ? body.id : '') : crypto.randomUUID()
          if (isUpdate && !id) return fail(res, 400, 'Missing id', traceId)

          let existing: { lentOn: string; returnedOn: string | null; expectedOn: string | null } | undefined
          if (isUpdate) {
            const rows = await db
              .select({ lentOn: goldLends.lentOn, returnedOn: goldLends.returnedOn, expectedOn: goldLends.expectedOn })
              .from(goldLends)
              .where(and(whereOrgFilter(goldLends, budgetScope), eq(goldLends.id, id)))
            existing = rows[0]
            if (!existing) return fail(res, 404, 'Lend not found', traceId)
          }

          let lentTo: string | undefined
          if (!isUpdate || body.lent_to !== undefined) {
            const parsed = reqText(body.lent_to)
            if (!parsed) return fail(res, 400, 'Who has the jewels?', traceId)
            lentTo = parsed
          }

          // Optional: '' or null clears it, anything else must be a positive amount.
          let amount: string | null | undefined
          if (body.amount !== undefined) {
            if (body.amount === null || body.amount === '') amount = null
            else {
              amount = moneyAmount(body.amount)
              if (!amount) return fail(res, 400, 'Amount must be a number greater than 0', traceId)
            }
          }

          let expectedOn: string | null | undefined
          if (body.expected_on !== undefined) {
            if (body.expected_on === null || body.expected_on === '') expectedOn = null
            else {
              expectedOn = strictIsoDate(body.expected_on)
              if (!expectedOn) return fail(res, 400, 'Expected back must be a date (YYYY-MM-DD)', traceId)
            }
          }

          let lentOn: string | undefined
          if (!isUpdate || body.lent_on !== undefined) {
            const parsed = strictIsoDate(body.lent_on)
            if (!parsed) return fail(res, 400, 'Lent on must be a date (YYYY-MM-DD)', traceId)
            lentOn = parsed
          }

          let returnedOn: string | null | undefined
          if (body.returned_on !== undefined) {
            if (body.returned_on === null || body.returned_on === '') returnedOn = null
            else {
              returnedOn = strictIsoDate(body.returned_on)
              if (!returnedOn) return fail(res, 400, 'Returned on must be a date (YYYY-MM-DD)', traceId)
            }
          }
          const finalLentOn = lentOn ?? existing?.lentOn
          const finalReturnedOn = returnedOn === undefined ? existing?.returnedOn ?? null : returnedOn
          if (finalLentOn && finalReturnedOn && finalReturnedOn < finalLentOn) {
            return fail(res, 400, 'Returned on cannot be before lent on', traceId)
          }
          const finalExpectedOn = expectedOn === undefined ? existing?.expectedOn ?? null : expectedOn
          if (finalLentOn && finalExpectedOn && finalExpectedOn < finalLentOn) {
            return fail(res, 400, 'Expected back cannot be before lent on', traceId)
          }

          const purpose = body.purpose !== undefined ? reqText(body.purpose) : undefined

          // A new lend needs items. An existing one may be saved empty: its last
          // item can be deleted or re-pledged elsewhere, and the lend must still
          // be editable (e.g. to mark it returned) rather than stuck.
          let itemIds: string[] | undefined
          if (!isUpdate || body.item_ids !== undefined) {
            const raw = body.item_ids
            if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string' && v.trim())) {
              return fail(res, 400, 'Pick at least one item', traceId)
            }
            itemIds = [...new Set(raw.map((v: string) => v.trim()))]
            if (!itemIds.length && !isUpdate) return fail(res, 400, 'Pick at least one item', traceId)

            const [rows, targets] = itemIds.length === 0 ? [[], null] : await Promise.all([
              db
                .select({ id: goldItems.id, name: goldItems.name, jewelLoanId: goldItems.jewelLoanId, lendId: goldItems.lendId })
                .from(goldItems)
                .where(and(whereOrgFilter(goldItems, budgetScope), inArray(goldItems.id, itemIds))),
              loadGoldPledgeTargets(db, scopeOrgId),
            ])
            if (rows.length !== itemIds.length) return fail(res, 400, 'One of those items no longer exists', traceId)
            for (const row of rows) {
              const conflict = targets ? goldPledgeConflict(row, targets, id) : null
              if (conflict) return fail(res, 409, conflict, traceId)
            }
          }

          await db.transaction(async (tx) => {
            if (!isUpdate) {
              await tx.insert(goldLends).values({
                orgId: scopeOrgId,
                id,
                lentTo: lentTo as string,
                purpose: purpose ?? null,
                amount: amount ?? null,
                lentOn: lentOn as string,
                expectedOn: expectedOn ?? null,
                returnedOn: returnedOn ?? null,
              })
            } else {
              const patch = { lentTo, purpose, amount, lentOn, expectedOn, returnedOn }
              // drizzle rejects an all-undefined SET, e.g. a call that only moves items.
              if (Object.values(patch).some((v) => v !== undefined)) {
                await tx
                  .update(goldLends)
                  .set(patch)
                  .where(and(whereOrgFilter(goldLends, budgetScope), eq(goldLends.id, id)))
              }
            }
            if (itemIds) {
              await tx
                .update(goldItems)
                .set({ lendId: null })
                .where(
                  itemIds.length
                    ? and(whereOrgFilter(goldItems, budgetScope), eq(goldItems.lendId, id), notInArray(goldItems.id, itemIds))
                    : and(whereOrgFilter(goldItems, budgetScope), eq(goldItems.lendId, id)),
                )
              if (itemIds.length) {
                await tx
                  .update(goldItems)
                  .set({ lendId: id, jewelLoanId: null })
                  .where(and(whereOrgFilter(goldItems, budgetScope), inArray(goldItems.id, itemIds)))
              }
            }
          })
          return ok(res, isUpdate ? true : id, traceId)
        }
        if (action === 'deleteLend') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          const removed = await db.transaction(async (tx) => {
            await tx
              .update(goldItems)
              .set({ lendId: null })
              .where(and(whereOrgFilter(goldItems, budgetScope), eq(goldItems.lendId, id)))
            return tx
              .delete(goldLends)
              .where(and(whereOrgFilter(goldLends, budgetScope), eq(goldLends.id, id)))
              .returning({ id: goldLends.id })
          })
          if (!removed.length) return fail(res, 404, 'Lend not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'addHistory' || action === 'updateHistory') {
          const isUpdate = action === 'updateHistory'
          const id = isUpdate ? (typeof body.id === 'string' ? body.id : '') : crypto.randomUUID()
          if (isUpdate && !id) return fail(res, 400, 'Missing id', traceId)

          let type: string | undefined
          if (!isUpdate || body.type !== undefined) {
            const raw = typeof body.type === 'string' ? body.type.trim().toUpperCase() : 'IN'
            if (raw !== 'IN' && raw !== 'OUT') {
              return fail(res, 400, 'Movement type must be IN or OUT', traceId)
            }
            type = raw
          }

          let name: string | undefined
          if (!isUpdate || body.name !== undefined) {
            const parsed = reqText(body.name)
            if (!parsed) return fail(res, 400, 'Item name is required', traceId)
            name = parsed
          }

          let weightG: string | undefined
          if (!isUpdate || body.weight_g !== undefined) {
            const parsed = goldWeight(body.weight_g)
            if (!parsed) return fail(res, 400, 'Weight must be a number greater than 0', traceId)
            weightG = parsed
          }

          if (!isUpdate) {
            const dateStr = typeof body.date === 'string' ? body.date : istIsoDate()
            await db.insert(goldHistory).values({
              orgId: scopeOrgId,
              id,
              date: dateStr,
              type: type as string,
              name: name as string,
              weightG: weightG as string,
              note: typeof body.note === 'string' ? body.note : null,
            })
            return ok(res, id, traceId)
          }

          const updated = await db
            .update(goldHistory)
            .set({
              date: typeof body.date === 'string' ? body.date : undefined,
              type,
              name,
              weightG,
              note: typeof body.note === 'string' ? body.note : undefined,
            })
            .where(and(whereOrgFilter(goldHistory, budgetScope), eq(goldHistory.id, id)))
            .returning({ id: goldHistory.id })
          if (!updated.length) return fail(res, 404, 'History entry not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'deleteHistory') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          const removed = await db
            .delete(goldHistory)
            .where(and(whereOrgFilter(goldHistory, budgetScope), eq(goldHistory.id, id)))
            .returning({ id: goldHistory.id })
          if (!removed.length) return fail(res, 404, 'History entry not found', traceId)
          return ok(res, true, traceId)
        }
      }

      if (mod === 'loans') {
        const typ = typeof body.type === 'string' ? body.type : ''
        if (action === 'addEntry' && typ === 'jewel') {
          const id = crypto.randomUUID()
          await db.insert(jewelLoans).values({
            orgId: scopeOrgId,
            id,
            name: String(body.name ?? ''),
            bank: typeof body.bank === 'string' ? body.bank : null,
            principal: String(num(body.principal as string | number)),
            rate: String(num(body.rate as string | number)),
            startDate: String(body.start_date ?? body.startDate ?? istIsoDate()),
            endDate: optionalDate(body.end_date) ?? optionalDate(body.endDate),
            paidAmount: String(num(body.paid_amount as string | number)),
            status: typeof body.status === 'string' ? body.status : 'Ongoing',
          })
          return ok(res, id, traceId)
        }
        if (action === 'updateEntry' && typ === 'jewel') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          await db
            .update(jewelLoans)
            .set({
              name: typeof body.name === 'string' ? body.name : undefined,
              bank: typeof body.bank === 'string' ? body.bank : undefined,
              principal: body.principal !== undefined ? String(num(body.principal as string | number)) : undefined,
              rate: body.rate !== undefined ? String(num(body.rate as string | number)) : undefined,
              startDate: typeof body.start_date === 'string' ? body.start_date : undefined,
              endDate: body.end_date !== undefined ? optionalDate(body.end_date) : undefined,
              paidAmount: body.paid_amount !== undefined ? String(num(body.paid_amount as string | number)) : undefined,
              status: typeof body.status === 'string' ? body.status : undefined,
            })
            .where(and(whereOrgFilter(jewelLoans, budgetScope), eq(jewelLoans.id, id)))
          return ok(res, true, traceId)
        }
        if (action === 'deleteEntry' && typ === 'jewel') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          const removed = await db.transaction(async (tx) => {
            // Loan first, so a bad or cross-org id 404s having touched nothing.
            const gone = await tx
              .delete(jewelLoans)
              .where(and(whereOrgFilter(jewelLoans, budgetScope), eq(jewelLoans.id, id)))
              .returning({ id: jewelLoans.id })
            if (!gone.length) return false
            // No FK: without this, items keep pointing at a loan that no longer exists.
            await tx
              .update(goldItems)
              .set({ jewelLoanId: null })
              .where(and(whereOrgFilter(goldItems, budgetScope), eq(goldItems.jewelLoanId, id)))
            await deleteLoanDependents(tx, budgetScope, 'jewel_loan', id)
            return true
          })
          if (!removed) return fail(res, 404, 'Loan not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'addEntry' && typ === 'cash') {
          const id = crypto.randomUUID()
          await db.insert(cashLoans).values({
            orgId: scopeOrgId,
            id,
            personName: String(body.person_name ?? ''),
            amountReceived: String(num(body.amount_received as string | number)),
            startDate: String(body.start_date ?? istIsoDate()),
            paidAmount: String(num(body.paid_amount as string | number)),
            status: typeof body.status === 'string' ? body.status : 'Ongoing',
          })
          return ok(res, id, traceId)
        }
        if (action === 'updateEntry' && typ === 'cash') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          await db
            .update(cashLoans)
            .set({
              personName: typeof body.person_name === 'string' ? body.person_name : undefined,
              amountReceived: body.amount_received !== undefined ? String(num(body.amount_received as string | number)) : undefined,
              startDate: typeof body.start_date === 'string' ? body.start_date : undefined,
              paidAmount: body.paid_amount !== undefined ? String(num(body.paid_amount as string | number)) : undefined,
              status: typeof body.status === 'string' ? body.status : undefined,
            })
            .where(and(whereOrgFilter(cashLoans, budgetScope), eq(cashLoans.id, id)))
          return ok(res, true, traceId)
        }
        if (action === 'deleteEntry' && typ === 'cash') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          const removed = await db.transaction(async (tx) => {
            const gone = await tx
              .delete(cashLoans)
              .where(and(whereOrgFilter(cashLoans, budgetScope), eq(cashLoans.id, id)))
              .returning({ id: cashLoans.id })
            if (!gone.length) return false
            await deleteLoanDependents(tx, budgetScope, 'cash_loan', id)
            return true
          })
          if (!removed) return fail(res, 404, 'Loan not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'addEntry' && !typ) {
          const id = crypto.randomUUID()
          await db.insert(emiLoans).values({
            orgId: scopeOrgId,
            id,
            name: String(body.name ?? ''),
            bank: typeof body.bank === 'string' ? body.bank : null,
            principal: String(num(body.principal as string | number)),
            rate: String(num(body.rate as string | number)),
            startDate: String(body.start_date ?? istIsoDate()),
            tenureMonths: parseInt(String(body.tenure_months ?? 0), 10) || 0,
            emiAmount: String(num(body.emi_amount as string | number)),
            paidEmis: parseInt(String(body.paid_emis ?? 0), 10) || 0,
            status: typeof body.status === 'string' ? body.status : 'Ongoing',
          })
          return ok(res, id, traceId)
        }
        if (action === 'updateEntry' && !typ) {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          await db
            .update(emiLoans)
            .set({
              name: typeof body.name === 'string' ? body.name : undefined,
              bank: typeof body.bank === 'string' ? body.bank : undefined,
              principal: body.principal !== undefined ? String(num(body.principal as string | number)) : undefined,
              rate: body.rate !== undefined ? String(num(body.rate as string | number)) : undefined,
              startDate: typeof body.start_date === 'string' ? body.start_date : undefined,
              tenureMonths:
                body.tenure_months !== undefined ? parseInt(String(body.tenure_months), 10) : undefined,
              emiAmount: body.emi_amount !== undefined ? String(num(body.emi_amount as string | number)) : undefined,
              paidEmis: body.paid_emis !== undefined ? parseInt(String(body.paid_emis), 10) : undefined,
              status: typeof body.status === 'string' ? body.status : undefined,
            })
            .where(and(whereOrgFilter(emiLoans, budgetScope), eq(emiLoans.id, id)))
          return ok(res, true, traceId)
        }
        if (action === 'deleteEntry' && !typ) {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          const removed = await db.transaction(async (tx) => {
            const gone = await tx
              .delete(emiLoans)
              .where(and(whereOrgFilter(emiLoans, budgetScope), eq(emiLoans.id, id)))
              .returning({ id: emiLoans.id })
            if (!gone.length) return false
            await deleteLoanDependents(tx, budgetScope, 'emi_loan', id)
            return true
          })
          if (!removed) return fail(res, 404, 'Loan not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'addHistory' && typ === 'jewel') {
          const id = crypto.randomUUID()
          await db.insert(jewelLoanRepayments).values({
            orgId: scopeOrgId,
            id,
            loanId: String(body.loan_id ?? ''),
            date: String(body.date ?? istIsoDate()),
            amount: String(num(body.amount as string | number)),
            note: typeof body.note === 'string' ? body.note : null,
          })
          return ok(res, id, traceId)
        }
        if (action === 'updateHistory' && typ === 'jewel') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          if (transactionIdFromMirrorId(id)) return fail(res, 409, MIRROR_READONLY_MESSAGE, traceId)
          await db
            .update(jewelLoanRepayments)
            .set({
              loanId: typeof body.loan_id === 'string' ? body.loan_id : undefined,
              date: typeof body.date === 'string' ? body.date : undefined,
              amount: body.amount !== undefined ? String(num(body.amount as string | number)) : undefined,
              note: typeof body.note === 'string' ? body.note : undefined,
            })
            .where(and(whereOrgFilter(jewelLoanRepayments, budgetScope), eq(jewelLoanRepayments.id, id)))
          return ok(res, true, traceId)
        }
        if (action === 'deleteHistory' && typ === 'jewel') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          await db.delete(jewelLoanRepayments).where(and(whereOrgFilter(jewelLoanRepayments, budgetScope), eq(jewelLoanRepayments.id, id)))
          // Deleting a mirrored row unlinks the transaction that made it.
          // Without this the row returns on that transaction's next save.
          await unlinkMirrorSource(db, budgetScope, id)
          return ok(res, true, traceId)
        }
        if (action === 'addHistory' && typ === 'emi') {
          const id = crypto.randomUUID()
          await db.insert(emiLoanRepayments).values({
            orgId: scopeOrgId,
            id,
            loanId: String(body.loan_id ?? ''),
            date: String(body.date ?? istIsoDate()),
            amount: String(num(body.amount as string | number)),
            note: typeof body.note === 'string' ? body.note : null,
          })
          return ok(res, id, traceId)
        }
        if (action === 'updateHistory' && typ === 'emi') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          if (transactionIdFromMirrorId(id)) return fail(res, 409, MIRROR_READONLY_MESSAGE, traceId)
          await db
            .update(emiLoanRepayments)
            .set({
              loanId: typeof body.loan_id === 'string' ? body.loan_id : undefined,
              date: typeof body.date === 'string' ? body.date : undefined,
              amount: body.amount !== undefined ? String(num(body.amount as string | number)) : undefined,
              note: typeof body.note === 'string' ? body.note : undefined,
            })
            .where(and(whereOrgFilter(emiLoanRepayments, budgetScope), eq(emiLoanRepayments.id, id)))
          return ok(res, true, traceId)
        }
        if (action === 'deleteHistory' && typ === 'emi') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          // Read the loan before deleting; afterwards there is nothing to point at.
          const [gone] = await db
            .select()
            .from(emiLoanRepayments)
            .where(and(whereOrgFilter(emiLoanRepayments, budgetScope), eq(emiLoanRepayments.id, id)))
            .limit(1)
          await db.delete(emiLoanRepayments).where(and(whereOrgFilter(emiLoanRepayments, budgetScope), eq(emiLoanRepayments.id, id)))
          // Deleting a mirrored row unlinks the transaction that made it.
          // Without this the row returns on that transaction's next save.
          await unlinkMirrorSource(db, budgetScope, id)
          return ok(res, true, traceId)
        }
        // Cash repayments had no update path, so the UI deleted and re-inserted,
        // churning the row id on every edit.
        if (action === 'updateHistory' && typ === 'cash') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          if (transactionIdFromMirrorId(id)) return fail(res, 409, MIRROR_READONLY_MESSAGE, traceId)
          await db
            .update(cashLoanRepayments)
            .set({
              loanId: typeof body.loan_id === 'string' ? body.loan_id : undefined,
              date: typeof body.date === 'string' ? body.date : undefined,
              amount: body.amount !== undefined ? String(num(body.amount as string | number)) : undefined,
              note: typeof body.note === 'string' ? body.note : undefined,
            })
            .where(and(whereOrgFilter(cashLoanRepayments, budgetScope), eq(cashLoanRepayments.id, id)))
          return ok(res, true, traceId)
        }
        if (action === 'addHistory' && typ === 'cash') {
          const id = crypto.randomUUID()
          await db.insert(cashLoanRepayments).values({
            orgId: scopeOrgId,
            id,
            loanId: String(body.loan_id ?? ''),
            date: String(body.date ?? istIsoDate()),
            amount: String(num(body.amount as string | number)),
            note: typeof body.note === 'string' ? body.note : null,
          })
          return ok(res, id, traceId)
        }
        if (action === 'deleteHistory' && typ === 'cash') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          await db.delete(cashLoanRepayments).where(and(whereOrgFilter(cashLoanRepayments, budgetScope), eq(cashLoanRepayments.id, id)))
          // Deleting a mirrored row unlinks the transaction that made it.
          // Without this the row returns on that transaction's next save.
          await unlinkMirrorSource(db, budgetScope, id)
          return ok(res, true, traceId)
        }
      }

      if (mod === 'subscriptions') {
        if (action === 'addEntry') {
          const name = String(body.name ?? '').trim()
          if (!name) return fail(res, 400, 'Name is required', traceId)
          const amount = num(body.amount as string | number)
          if (!Number.isFinite(amount) || amount <= 0) {
            return fail(res, 400, 'Amount must be a number greater than 0', traceId)
          }
          const cycle = parseBillingCycle(String(body.billing_cycle ?? 'monthly'))
          if (!cycle) {
            return fail(res, 400, `Billing cycle must be one of: ${BILLING_CYCLES.join(', ')}`, traceId)
          }
          const status = normalizeSubscriptionStatus(body.status)
          if (!status) return fail(res, 400, 'Status must be active or cancelled', traceId)

          const id = crypto.randomUUID()
          await db.insert(subscriptions).values({
            orgId: scopeOrgId,
            id,
            name,
            category: typeof body.category === 'string' ? body.category : null,
            amount: String(amount),
            currency: typeof body.currency === 'string' ? body.currency : 'INR',
            billingCycle: cycle,
            startDate: String(body.start_date ?? istIsoDate()),
            endDate: optionalDate(body.end_date),
            autopay: Boolean(body.autopay),
            status,
            paymentMethod: typeof body.payment_method === 'string' ? body.payment_method : null,
            appUuid: typeof body.app_uuid === 'string' ? body.app_uuid : null,
            notes: typeof body.notes === 'string' ? body.notes : null,
          })
          return ok(res, id, traceId)
        }
        if (action === 'updateEntry') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          if (typeof body.name === 'string' && !body.name.trim()) {
            return fail(res, 400, 'Name is required', traceId)
          }
          if (body.amount !== undefined) {
            const amt = num(body.amount as string | number)
            if (!Number.isFinite(amt) || amt <= 0) {
              return fail(res, 400, 'Amount must be a number greater than 0', traceId)
            }
          }
          if (typeof body.billing_cycle === 'string' && !parseBillingCycle(body.billing_cycle)) {
            return fail(res, 400, `Billing cycle must be one of: ${BILLING_CYCLES.join(', ')}`, traceId)
          }
          if (body.status !== undefined && !normalizeSubscriptionStatus(body.status)) {
            return fail(res, 400, 'Status must be active or cancelled', traceId)
          }
          const updated = await db
            .update(subscriptions)
            .set({
              name: typeof body.name === 'string' ? body.name.trim() : undefined,
              category: typeof body.category === 'string' ? body.category : undefined,
              amount: body.amount !== undefined ? String(num(body.amount as string | number)) : undefined,
              currency: typeof body.currency === 'string' ? body.currency : undefined,
              billingCycle:
                typeof body.billing_cycle === 'string'
                  ? (parseBillingCycle(body.billing_cycle) ?? undefined)
                  : undefined,
              startDate: typeof body.start_date === 'string' ? body.start_date : undefined,
              endDate: body.end_date !== undefined ? optionalDate(body.end_date) : undefined,
              autopay: body.autopay !== undefined ? Boolean(body.autopay) : undefined,
              status: body.status !== undefined ? (normalizeSubscriptionStatus(body.status) ?? undefined) : undefined,
              paymentMethod: typeof body.payment_method === 'string' ? body.payment_method : undefined,
              appUuid: typeof body.app_uuid === 'string' ? body.app_uuid : undefined,
              notes: typeof body.notes === 'string' ? body.notes : undefined,
              updatedAt: new Date(),
            })
            .where(and(whereOrgFilter(subscriptions, budgetScope), eq(subscriptions.id, id)))
            .returning({ id: subscriptions.id })
          // Without this an update to a missing or other-org id reported success.
          if (!updated.length) return fail(res, 404, 'Subscription not found', traceId)
          return ok(res, true, traceId)
        }
        // Charge CRUD mirrors the loan repayment handlers: a charge posted from
        // a transaction carries the derived id `txn:<txnId>` and stays owned by
        // that transaction, so it is read-only here.
        if (action === 'addCharge') {
          const subscriptionId = typeof body.subscription_id === 'string' ? body.subscription_id.trim() : ''
          if (!subscriptionId) return fail(res, 400, 'Missing subscription_id', traceId)
          const amount = num(body.amount as string | number)
          if (!Number.isFinite(amount) || amount <= 0) {
            return fail(res, 400, 'Amount must be a number greater than 0', traceId)
          }
          const owner = await db
            .select({ id: subscriptions.id })
            .from(subscriptions)
            .where(and(whereOrgFilter(subscriptions, budgetScope), eq(subscriptions.id, subscriptionId)))
          if (!owner.length) return fail(res, 404, 'Subscription not found', traceId)

          const id = crypto.randomUUID()
          await db.insert(subscriptionCharges).values({
            orgId: scopeOrgId,
            id,
            subscriptionId,
            date: String(body.date ?? istIsoDate()),
            amount: String(amount),
            note: typeof body.note === 'string' ? body.note : null,
          })
          return ok(res, id, traceId)
        }
        if (action === 'updateCharge') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          if (transactionIdFromMirrorId(id)) return fail(res, 409, MIRROR_READONLY_MESSAGE, traceId)
          if (body.amount !== undefined) {
            const amt = num(body.amount as string | number)
            if (!Number.isFinite(amt) || amt <= 0) {
              return fail(res, 400, 'Amount must be a number greater than 0', traceId)
            }
          }
          const updated = await db
            .update(subscriptionCharges)
            .set({
              subscriptionId: typeof body.subscription_id === 'string' ? body.subscription_id : undefined,
              date: typeof body.date === 'string' ? body.date : undefined,
              amount: body.amount !== undefined ? String(num(body.amount as string | number)) : undefined,
              note: typeof body.note === 'string' ? body.note : undefined,
            })
            .where(and(whereOrgFilter(subscriptionCharges, budgetScope), eq(subscriptionCharges.id, id)))
            .returning({ id: subscriptionCharges.id })
          if (!updated.length) return fail(res, 404, 'Charge not found', traceId)
          return ok(res, true, traceId)
        }
        if (action === 'deleteCharge') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)
          await db
            .delete(subscriptionCharges)
            .where(and(whereOrgFilter(subscriptionCharges, budgetScope), eq(subscriptionCharges.id, id)))
          // Deleting a mirrored row unlinks the transaction that made it, or it
          // returns on that transaction's next save.
          await unlinkMirrorSource(db, budgetScope, id)
          return ok(res, true, traceId)
        }
        if (action === 'deleteEntry') {
          const id = typeof body.id === 'string' ? body.id : ''
          if (!id) return fail(res, 400, 'Missing id', traceId)

          // Order matters: drop the subscription FIRST so a bad or cross-org id
          // 404s without having already deleted anything.
          const removed = await db
            .delete(subscriptions)
            .where(and(whereOrgFilter(subscriptions, budgetScope), eq(subscriptions.id, id)))
            .returning({ id: subscriptions.id })
          if (!removed.length) return fail(res, 404, 'Subscription not found', traceId)

          // Unlink every transaction pointing at it before the charges go.
          //
          // A charge posted from the register has the derived id `txn:<txnId>`
          // and is owned by that transaction, so deleting the row alone is not
          // enough: `ref_id` would still name the dead subscription and
          // `syncTransactionMirror` would re-insert the charge on that
          // transaction's next save. Clearing by `ref_id` also catches
          // transactions that never produced a charge (a non-Expense row, or a
          // zero amount), which a per-charge unlink would miss.
          await db
            .update(transactions)
            .set({ refKind: null, refId: null })
            .where(
              and(
                whereOrgFilter(transactions, budgetScope),
                eq(transactions.refKind, SUBSCRIPTION_REF_KIND),
                eq(transactions.refId, id),
              ),
            )

          // There is no FK, so the charges do not cascade on their own.
          await db
            .delete(subscriptionCharges)
            .where(and(whereOrgFilter(subscriptionCharges, budgetScope), eq(subscriptionCharges.subscriptionId, id)))
          return ok(res, true, traceId)
        }
      }

      if (action === 'saveOpeningBal') {
        const data = body.data as Record<string, unknown> | undefined
        if (!data || typeof data !== 'object') return fail(res, 400, 'Invalid opening balance payload', traceId)
        const ob: Record<string, number> = {}
        for (const [k, v] of Object.entries(data)) {
          const n = typeof v === 'number' ? v : parseFloat(String(v))
          if (Number.isFinite(n)) ob[k] = n
        }
        await mergeFintrackerSettings(db, em, budgetScope, { openingBal: ob })
        return ok(res, true, traceId)
      }

      if (action === 'saveBudget') {
        const budgets = body.budgets as { id?: string; name: string; amount: number; startMonth?: string | null; endMonth?: string | null }[] | undefined
        if (!Array.isArray(budgets)) return fail(res, 400, 'Invalid budgets', traceId)
        const rng = resolvePostedBudgetRange(body)
        if (!rng.ok) return fail(res, 400, rng.error, traceId)
        const deleteWhere = and(
          budgetRowsBaseWhere(budgetScope),
          rng.startMonth ? eq(budget.startMonth, rng.startMonth) : isNull(budget.startMonth),
          rng.endMonth ? eq(budget.endMonth, rng.endMonth) : isNull(budget.endMonth)
        )
        await db.delete(budget).where(deleteWhere)
        for (const e of budgets) {
          if (!e?.name?.trim()) continue
          await db.insert(budget).values({
            id: e.id && typeof e.id === 'string' ? e.id : crypto.randomUUID(),
            orgId: scopeOrgId,
            monthYear: rng.monthYear,
            category: e.name.trim(),
            amount: String(num(e.amount)),
            startMonth: e.startMonth ?? rng.startMonth,
            endMonth: e.endMonth ?? rng.endMonth,
          })
        }
        return ok(res, true, traceId)
      }

      if (action === 'addBudgetEntry') {
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        const amt = num(body.amt as string | number)
        if (!name) return fail(res, 400, 'Invalid budget entry', traceId)
        const rng = resolvePostedBudgetRange(body)
        if (!rng.ok) return fail(res, 400, rng.error, traceId)
        const base = budgetRowsBaseWhere(budgetScope)
        const selectWhere = and(
          base,
          eq(budget.category, name),
          rng.startMonth ? eq(budget.startMonth, rng.startMonth) : isNull(budget.startMonth),
          rng.endMonth ? eq(budget.endMonth, rng.endMonth) : isNull(budget.endMonth)
        )
        const [existing] = await db
          .select()
          .from(budget)
          .where(selectWhere)
          .limit(1)
        if (existing) {
          await db
            .update(budget)
            .set({ amount: String(amt) })
            .where(eq(budget.id, existing.id))
          return ok(res, { id: existing.id, name, amount: amt, monthYear: rng.monthYear, startMonth: rng.startMonth, endMonth: rng.endMonth }, traceId)
        }
        const id = crypto.randomUUID()
        await db.insert(budget).values({
          id,
          orgId: scopeOrgId,
          monthYear: rng.monthYear,
          category: name,
          amount: String(amt),
          startMonth: rng.startMonth,
          endMonth: rng.endMonth,
        })
        return ok(res, { id, name, amount: amt, monthYear: rng.monthYear, startMonth: rng.startMonth, endMonth: rng.endMonth }, traceId)
      }

      if (action === 'updateBudgetEntry') {
        const id = typeof body.id === 'string' ? body.id : ''
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        const amt = num(body.amt as string | number)
        if (!id || !name) return fail(res, 400, 'Invalid budget entry', traceId)
        const base = budgetRowsBaseWhere(budgetScope)
        const [existingRow] = await db.select().from(budget).where(and(eq(budget.id, id), base)).limit(1)
        if (!existingRow) return fail(res, 404, 'Budget entry not found', traceId)
        const hasRangeFields =
          Object.prototype.hasOwnProperty.call(body, 'startMonth') ||
          Object.prototype.hasOwnProperty.call(body, 'endMonth')
        let rng: { startMonth: string | null; endMonth: string | null; monthYear: string }
        if (hasRangeFields) {
          const parsed = resolvePostedBudgetRangeForUpdate(body, {
            startMonth: existingRow.startMonth ?? null,
            endMonth: existingRow.endMonth ?? null,
            monthYear: existingRow.monthYear,
          })
          if (!parsed.ok) return fail(res, 400, parsed.error, traceId)
          rng = parsed
        } else {
          rng = {
            startMonth: existingRow.startMonth ?? null,
            endMonth: existingRow.endMonth ?? null,
            monthYear: existingRow.monthYear,
          }
        }
        const deleteWhere2 = and(
          base,
          eq(budget.category, name),
          rng.startMonth ? eq(budget.startMonth, rng.startMonth) : isNull(budget.startMonth),
          rng.endMonth ? eq(budget.endMonth, rng.endMonth) : isNull(budget.endMonth),
          ne(budget.id, id)
        )
        await db.delete(budget).where(deleteWhere2)
        await db
          .update(budget)
          .set({ monthYear: rng.monthYear, category: name, amount: String(amt), startMonth: rng.startMonth, endMonth: rng.endMonth })
          .where(and(eq(budget.id, id), base))
        return ok(res, true, traceId)
      }

      if (action === 'deleteBudgetEntry') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return fail(res, 400, 'Missing id', traceId)
        await db.delete(budget).where(and(eq(budget.id, id), budgetRowsBaseWhere(budgetScope)))
        return ok(res, true, traceId)
      }

      if (action === 'addRow') {
        const input = readTxnInput(body)
        if (!input.ok) return fail(res, 400, input.error, traceId)
        const { iso, amount: amt, type: typeStr, category, mode } = input.value
        // The client names the row (a UUID made on the device) so that a save
        // retried after a timeout or a 500 is the same row, not a second copy.
        // Anything that is not a UUID is ignored and the server names it, with
        // the same time-ordered id the client would have made.
        const id = isUuid(body.id) ? body.id.toLowerCase() : newClientId()
        // The cycle label comes from the date, not from the month the client was
        // viewing: with a custom anchor, "today" can already belong to next
        // month's cycle, and filing it under the open view hid it from the
        // cycle its date falls in. `getData` filters on this stored label, so
        // this is the one place the anchor is applied to a transaction.
        const my = await cycleLabelForIsoDate(db, em, budgetScope, iso)
        const xferTo = readTransferToFromBody(body, typeStr)
        const posted = readRefFromBody(body)
        // A savings deposit is derived from the transfer destination, not typed:
        // the user already picked the account in "Transfer To".
        const savingsTarget = await resolveSavingsTransferTarget(db, budgetScope, typeStr, xferTo)
        const refKind = savingsTarget ? 'savings' : posted.refKind
        const refId = savingsTarget ?? posted.refId
        const desc = String(body.desc ?? '')
        const notes = typeof body.notes === 'string' ? body.notes : ''
        // The row and its mirror commit together or not at all. They used to be
        // two separate writes: a mirror failure returned 500 after the row was
        // already saved, and the client's retry then saved it a second time.
        const outcome = await db.transaction(async (tx) => {
          const inserted = await tx
            .insert(transactions)
            .values({
              id,
              orgId: scopeOrgId,
              date: iso,
              description: desc,
              amount: String(amt),
              category,
              type: typeStr,
              mode,
              transferTo: xferTo,
              notes,
              monthYear: my,
              refKind,
              refId,
            })
            .onConflictDoNothing({ target: transactions.id })
            .returning({ id: transactions.id })
          if (!inserted.length) {
            // Already there: a retry of a save that landed. Its mirror was
            // written with it, so nothing more to do — unless the id is in use
            // by a different entry (or another org), which must not pass as saved.
            const [existing] = await tx
              .select()
              .from(transactions)
              .where(and(whereOrgFilter(transactions, budgetScope), eq(transactions.id, id)))
              .limit(1)
            const same =
              existing &&
              String(existing.date) === iso &&
              Number(existing.amount) === amt &&
              existing.type === typeStr &&
              (existing.category ?? '') === category &&
              (existing.mode ?? '') === mode &&
              existing.description === desc
            return same ? ('existing' as const) : ('conflict' as const)
          }
          await syncTransactionMirror(tx, budgetScope, scopeOrgId, {
            txnId: id,
            prevRefKind: null,
            refKind,
            refId,
            isoDate: iso,
            amount: amt,
            note: desc,
            type: typeStr,
          })
          return 'created' as const
        })
        if (outcome === 'conflict') {
          return fail(
            res,
            409,
            'This entry was already saved with different details. Refresh the list and edit it there.',
            traceId,
          )
        }
        return ok(res, id, traceId)
      }

      if (action === 'updateRow') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return fail(res, 400, 'Invalid transaction', traceId)
        // `Savings` is legacy; it is only accepted below if the row already has it.
        const input = readTxnInput(body, { allowLegacySavings: true })
        if (!input.ok) return fail(res, 400, input.error, traceId)
        const { iso, amount: amt, type: typeStr, category, mode } = input.value
        // Re-derived on every save so changing the date moves the row to the
        // cycle the new date belongs to (see `addRow`).
        const my = await cycleLabelForIsoDate(db, em, budgetScope, iso)
        const xferTo = readTransferToFromBody(body, typeStr)
        const posted = readRefFromBody(body)
        const savingsTarget = await resolveSavingsTransferTarget(db, budgetScope, typeStr, xferTo)
        const refKind = savingsTarget ? 'savings' : posted.refKind
        const refId = savingsTarget ?? posted.refId
        const desc = String(body.desc ?? '')
        const notes = typeof body.notes === 'string' ? body.notes : ''
        const outcome = await db.transaction(async (tx) => {
          // Read the old ref before overwriting it: repointing a transaction has
          // to remove the mirror from wherever it used to be. Locked so a
          // concurrent edit cannot repoint it in between.
          const [before] = await tx
            .select({ refKind: transactions.refKind, type: transactions.type })
            .from(transactions)
            .where(and(whereOrgFilter(transactions, budgetScope), eq(transactions.id, id)))
            .limit(1)
            .for('update')
          // Deleted elsewhere, or never this org's: no update and, above all,
          // no mirror — writing one here used to leave an orphan behind.
          if (!before) return 'missing' as const
          if (typeStr === 'Savings' && before.type !== 'Savings') return 'badType' as const
          const updated = await tx
            .update(transactions)
            .set({
              date: iso,
              description: desc,
              amount: String(amt),
              category,
              type: typeStr,
              mode,
              transferTo: xferTo,
              notes,
              monthYear: my,
              refKind,
              refId,
            })
            .where(and(whereOrgFilter(transactions, budgetScope), eq(transactions.id, id)))
            .returning({ id: transactions.id })
          if (!updated.length) return 'missing' as const
          await syncTransactionMirror(tx, budgetScope, scopeOrgId, {
            txnId: id,
            prevRefKind: before.refKind ?? null,
            refKind,
            refId,
            isoDate: iso,
            amount: amt,
            note: desc,
            type: typeStr,
          })
          return 'updated' as const
        })
        if (outcome === 'missing') {
          return fail(res, 404, 'This entry no longer exists — it may have been deleted. Refresh the list.', traceId)
        }
        if (outcome === 'badType') return fail(res, 400, 'Type must be Expense, Income or Transfer', traceId)
        return ok(res, true, traceId)
      }

      if (action === 'deleteRow') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) return fail(res, 400, 'Missing id', traceId)
        await db.transaction(async (tx) => {
          // RETURNING hands back the deleted row's ref, so there is no separate
          // read that could go stale.
          const [gone] = await tx
            .delete(transactions)
            .where(and(whereOrgFilter(transactions, budgetScope), eq(transactions.id, id)))
            .returning({ refKind: transactions.refKind })
          // Already gone (a double tap, another device): nothing to retire.
          if (!gone) return
          // Deleting the register entry retires its mirror too — the mirror only
          // ever existed because this transaction created it.
          await syncTransactionMirror(tx, budgetScope, scopeOrgId, {
            txnId: id,
            prevRefKind: gone.refKind ?? null,
            refKind: null,
            refId: null,
            isoDate: '',
            amount: 0,
            note: '',
            type: '',
          })
        })
        return ok(res, true, traceId)
      }

      if (action === 'configure') {
        const patch: Record<string, unknown> = {}
        if (body.expensesSheetId !== undefined) patch.expensesSheetId = body.expensesSheetId
        if (body.assetsSheetId !== undefined) patch.assetsSheetId = body.assetsSheetId
        await mergeFintrackerSettings(db, em, budgetScope, patch)
        return ok(res, true, traceId)
      }

      if (action === 'ensureMonth') {
        return ok(res, true, traceId)
      }

      if (action === 'gemini') {
        return fail(res, 501, 'Gemini is not configured on this server.', traceId)
      }

      return fail(res, 400, `Unknown POST action: ${mod ? `${mod}/` : ''}${action}`, traceId)
    }

    res.setHeader('Allow', 'GET, POST')
    return fail(res, 405, 'Method not allowed', traceId)
  } catch (e) {
    console.error('[fintracker /api]', traceId, e)
    return fail(res, 500, publicError(e, 'Server error — please try again.'), traceId)
  }
}
