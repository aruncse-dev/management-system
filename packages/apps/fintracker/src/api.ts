import { Budget, BudgetEntry, MonthRef, OpeningBal, Transaction } from './types';
import type { FintrackerPrefs } from './expenseCycle';
import { API_URL } from './constants';
import { normalizeLendingSheetSlug } from './lib/lendingSheetSlug';
import { isUuid, newClientId } from '@fintracker-vault/utils';

type ApiResponse<T> = { ok: true; data: T; traceId?: string; debug?: Record<string, unknown> } | { ok: false; error: string; traceId?: string };

// App API base comes from config.ts (default: same-origin /api)
const BASE = API_URL;
const DEBUG = process.env.NEXT_PUBLIC_DEBUG === 'true';

function generateTraceId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Requests give up after this long. On a phone resuming from the background
 * the first request can stall instead of failing; without a cap the page (or
 * a save) spins forever.
 *
 * Writes are capped too. A write that "times out" may still have saved, so
 * the message says so; only `addRow`, which the server de-duplicates by the
 * id the client sends, is retried automatically.
 */
const READ_TIMEOUT_MS = 20000
const WRITE_TIMEOUT_MS = 20000
/** Broker syncs call out to third parties and can legitimately take a while. */
const SYNC_TIMEOUT_MS = 90000

const READ_TIMEOUT_MESSAGE = 'Request timed out — check your connection and try again.'
const WRITE_TIMEOUT_MESSAGE =
  'No reply from the server in 20 seconds — it may or may not have saved. Check your connection, then check the list before trying again.'

/**
 * An API failure, with what a caller needs to decide whether trying again is
 * safe: no answer at all (timeout, network) or a server error (5xx) is worth
 * one more go; a refusal (4xx) will only be refused again.
 */
export class ApiError extends Error {
  status?: number
  traceId?: string
  /** True when the request may never have reached the server, or the server failed. */
  retryable: boolean
  constructor(message: string, opts: { status?: number; traceId?: string; retryable?: boolean } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = opts.status
    this.traceId = opts.traceId
    this.retryable = opts.retryable ?? false
  }
}

function isRetryable(e: unknown): boolean {
  if (e instanceof ApiError) return e.retryable
  // `fetch` rejects with a TypeError ("Failed to fetch") when nothing came back.
  return e instanceof TypeError
}

/**
 * Run a request (request AND body) under one timeout. The body read is inside
 * the window so a stalled download is caught too, and the timer is always
 * cleared.
 */
async function withTimeout<T>(
  run: (signal: AbortSignal | undefined) => Promise<T>,
  ms: number = READ_TIMEOUT_MS,
  message: string = READ_TIMEOUT_MESSAGE,
): Promise<T> {
  const ctrl = typeof AbortController === 'undefined' ? null : new AbortController()
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : undefined
  try {
    return await run(ctrl?.signal)
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new ApiError(message, { retryable: true })
    }
    // `fetch` itself rejects with a TypeError ("Failed to fetch", "Load
    // failed") when no response came back at all.
    if (e instanceof TypeError) {
      throw new ApiError("Couldn't reach the server — check your connection and try again.", { retryable: true })
    }
    throw e
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function withReadTimeout<T>(run: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
  return withTimeout(run)
}

async function parseResponse<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (text.trim().startsWith('<')) {
    const isLoginPage = text.includes('accounts.google.com');
    throw new ApiError(
      isLoginPage
        ? 'Received a sign-in page instead of API JSON — sign in to the app and ensure /api routes are reachable.'
        : 'Unexpected HTML from API — check NEXT_PUBLIC_API_URL, server logs, and DATABASE_URL.',
      { status: res.status, retryable: res.status >= 500 },
    );
  }
  let json: ApiResponse<T>;
  try {
    json = JSON.parse(text);
  } catch {
    // A plain-text error page (a crash before the handler could answer).
    throw new ApiError(`Server error (${res.status}) — try again in a moment.`, {
      status: res.status,
      retryable: res.status >= 500 || res.status === 0,
    });
  }
  if (!json.ok) {
    throw new ApiError(json.error, { status: res.status, traceId: json.traceId, retryable: res.status >= 500 });
  }
  if (DEBUG) {
    const msg: any = { traceId: json.traceId };
    if (json.debug) msg.debug = json.debug;
    console.log('[API Trace]', msg);
  }
  return json.data;
}

function invalidateCache(matcher?: { action?: string; params?: Record<string, string> }) {
  void matcher;
}

function clearPersistentCache() {
  // No persistent cache in client anymore.
}

async function get<T>(
  action: string,
  params: Record<string, string> = {},
  options: { cache?: boolean } = {}
): Promise<T> {
  void options;
  const url = new URL(BASE, window.location.origin);
  const traceId = generateTraceId();
  url.searchParams.set('action', action);
  url.searchParams.set('traceId', traceId);
  if (DEBUG) url.searchParams.set('debug', 'true');
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  return await withReadTimeout(async signal =>
    parseResponse<T>(await fetch(url.toString(), { credentials: 'same-origin', redirect: 'follow', cache: 'no-store', signal })),
  )
}

async function post<T>(body: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<T> {
  const traceId = generateTraceId();
  const payload = {
    ...body,
    traceId,
    ...(DEBUG && { debug: true }),
  };
  return await withTimeout(
    async signal =>
      parseResponse<T>(
        await fetch(BASE, {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify(payload),
          redirect: 'follow',
          signal,
        }),
      ),
    opts.timeoutMs ?? WRITE_TIMEOUT_MS,
    WRITE_TIMEOUT_MESSAGE,
  );
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/**
 * Save a new transaction, retrying once if there was no answer or the server
 * failed.
 *
 * Safe to retry because the row is named here, on the device: the server
 * inserts with `ON CONFLICT (id) DO NOTHING`, so a first attempt that did land
 * makes the second a no-op that returns the same id. Callers that keep a draft
 * (quick add, the form) pass their own `id` so a later manual retry is the same
 * row too.
 */
async function addRowIdempotent(p: Record<string, unknown>): Promise<string> {
  const id = isUuid(p.id) ? p.id : newClientId();
  const body = { action: 'addRow', ...p, id };
  try {
    return await post<string>(body);
  } catch (e) {
    if (!isRetryable(e)) throw e;
    await sleep(800);
    return await post<string>(body);
  }
}

/** `exportData`: rows as stored, grouped by module. Only the shape the client reads is typed. */
export interface ExportPayload {
  format: 'fintracker-export'
  version: number
  exportedAt: string
  org: { id: string; name: string }
  counts: Record<string, number>
  transactions: import('./lib/exportData').ExportTxnRow[]
  [section: string]: unknown
}

/** A cross-month search hit: the row plus the cycle it is filed under (`YYYY-MM`). */
export type SearchTxnRow = Transaction & { monthYear: string }

export interface InitData {
  months: MonthRef[];
  budget: Budget;
  openingBal: OpeningBal;
  fintracker: FintrackerPrefs;
  currency?: SupportedCurrency;
  roundOff?: boolean;
}

const _initInflightByKey = new Map<string, Promise<InitData>>();

/** Loads `init` for the calendar month (budget merges global + month-specific overrides). */
export function loadInitDataDeduped(month: string, year: string): Promise<InitData> {
  const key = `${month}\t${year}`;
  let p = _initInflightByKey.get(key);
  if (!p) {
    p = get<InitData>('init', { month, year }).finally(() => {
      _initInflightByKey.delete(key);
    });
    _initInflightByKey.set(key, p);
  }
  return p;
}

export interface RawLendingRow {
  id: string;
  date: string;
  name: string;
  amount: number | string;
  type: string;
  description: string;
}

export interface RawSavingsRow {
  id: string;
  date: string;
  /** payment_sources.id */
  account: string;
  accountName?: string;
  amount: number | string;
  desc: string;
  type: string;
  /** payment_sources.id */
  toAccount?: string;
  toAccountName?: string;
  category?: string;
}

export interface RawGoldRow {
  id: string;
  name: string;
  weight_g: number | string;
  person_id: string | null;
  location_id: string | null;
  /** At most one is set. A closed loan / returned lend link is kept as history. */
  jewel_loan_id: string | null;
  lend_id: string | null;
}

/** Jewels handed to someone else; items point back via `RawGoldRow.lend_id`. */
export interface RawGoldLendRow {
  id: string;
  lent_to: string;
  purpose: string;
  /** What they raised on the jewels; null when not recorded. */
  amount: number | null;
  lent_on: string;
  expected_on: string | null;
  /** Null while the jewels are still with them. */
  returned_on: string | null;
}

export type InvestmentTxnKind = 'paid' | 'expense' | 'received';
export type OtherInvestmentType = 'land' | 'shares' | 'chit' | 'business' | 'other';

export interface RawOtherInvestmentRow {
  id: string;
  name: string;
  type: OtherInvestmentType;
  area_sqft: number | null;
  /** Agreed purchase price; null when not bought in installments / not recorded. */
  price: number | null;
  /** Today's estimate for the whole holding; null = not valued yet. */
  current_value: number | null;
  status: 'active' | 'sold';
}

export interface RawOtherInvestmentTxnRow {
  id: string;
  investment_id: string;
  date: string;
  kind: InvestmentTxnKind;
  amount: number;
  description: string;
}

export interface GoldResource {
  id: string;
  type: 'person' | 'location';
  name: string;
  skip: boolean;
  org_id?: string;
}

export interface RawGoldHistoryRow {
  id: string;
  date: string;
  type: 'IN' | 'OUT';
  name: string;
  weight_g: number | string;
  note?: string;
}

export interface RawEmiRow {
  id: string;
  name: string;
  bank: string;
  principal: number | string;
  rate: number | string;
  start_date: string;
  tenure_months: number | string;
  emi_amount: number | string;
  paid_emis: number | string;
  status: string;
}

export interface RawJewelLoanRow {
  id: string;
  name: string;
  bank: string;
  principal: number | string;
  rate: number | string;
  start_date: string;
  end_date: string;
  paid_amount: number | string;
  status: string;
}

export interface RawJewelLoanHistoryRow {
  id: string;
  loan_id: string;
  date: string;
  amount: number | string;
  note?: string;
}

/** Repayment rows share one shape across all three loan types. */
export interface RawEmiLoanHistoryRow {
  id: string;
  loan_id: string;
  date: string;
  amount: number | string;
  note?: string;
}

export interface RawCashLoanRow {
  id: string;
  person_name: string;
  amount_received: number | string;
  start_date: string;
  paid_amount: number | string;
  status?: string;
}

export interface RawCashLoanHistoryRow {
  id: string;
  loan_id: string;
  date: string;
  amount: number | string;
  note?: string;
}

export type SupportedCurrency = 'INR' | 'USD' | 'AED';

export interface GoldSettings {
  goldRate: number;
  /** ISO time the gold rate was last saved; absent for rates saved before it was tracked. */
  goldRateUpdatedAt?: string;
  usdToInr?: number;
  loansSpreadsheetId?: string;
  emiSheetName?: string;
  expensesSheetId?: string;
  assetsSheetId?: string;
  currency?: SupportedCurrency;
  roundOff?: boolean;
  /** Parsed from org/user settings `.fintracker`. */
  fintracker?: FintrackerPrefs;
  /** Same object as JSON string (for copy / backup). */
  fintrackerJson?: string;
}

export type IntegrationProviderInfo = {
  slug: string;
  name: string;
  menuSlugs?: string[];
  actions?: {
    login?: boolean;
    syncStocks?: boolean;
    syncMutualFunds?: boolean;
  };
};

export type IntegrationTokenStatus = {
  hasToken: boolean;
  hasAccessToken?: boolean;
  accessTokenExpiry?: string;
  expired?: boolean;
};

export interface ProfileData {
  email: string;
  displayName: string | null;
  activeOrgId: string | null;
  orgs: { id: string; name: string }[];
  integrations?: IntegrationProviderInfo[];
}

export type AccountUsedFor = 'savings' | 'monthly' | 'both';

/** What kind of account this is. Labels and groups; never changes a total. */
export type AccountKind = 'savings_bank' | 'rd' | 'fd' | 'cash' | 'other';

export interface AccountRow {
  id: string;
  orgId: string | null;
  name: string;
  description: string | null;
  usedFor: string;
  /** Widened like `usedFor`: the server is the authority on the valid set. */
  accountKind: string;
  isActive: boolean;
  /** `YYYY-MM-DD` once closed; null while open. */
  closedOn?: string | null;
  sortOrder: number;
  /** Recurring deposit: set only when this account is an RD. */
  rdInstalment?: number | null;
  rdDay?: number | null;
  rdMonths?: number | null;
  rdStartDate?: string | null;
  rdMaturityAmount?: number | null;
}

export type CreditSourceCategory = 'credit_card' | 'informal';

export interface CreditSourceRow {
  id: string;
  orgId: string | null;
  name: string;
  description: string | null;
  category: string;
  isActive: boolean;
  sortOrder: number;
}

/** One charge actually taken for a subscription. */
export interface RawSubscriptionChargeRow {
  id: string;
  subscription_id: string;
  date: string;
  amount: number | string;
  note?: string;
}

export type AccountPayload = {
  id?: string;
  name: string;
  description?: string | null;
  usedFor: AccountUsedFor;
  accountKind?: AccountKind;
  /** Empty string clears it (reopens the account); omit to leave unchanged. */
  closedOn?: string | null;
  isActive?: boolean;
  sortOrder?: number;
  /** Blank or omitted `rdInstalment` clears every other RD field server-side. */
  rdInstalment?: number | string | null;
  rdDay?: number | string | null;
  rdMonths?: number | string | null;
  rdStartDate?: string | null;
  rdMaturityAmount?: number | string | null;
};

export type CreditSourcePayload = {
  id?: string;
  name: string;
  description?: string | null;
  category: CreditSourceCategory;
  isActive?: boolean;
  sortOrder?: number;
};

async function restJson<T>(path: string, init?: RequestInit): Promise<T> {
  const url = new URL(path, window.location.origin).toString();
  const isWrite = Boolean(init?.method && init.method.toUpperCase() !== 'GET');
  return await withTimeout(
    async signal => {
      const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...init, signal });
      const text = await res.text();
      if (text.trim().startsWith('<')) {
        throw new Error('Unexpected HTML from API');
      }
      const json = JSON.parse(text) as ApiResponse<T>;
      if (!json.ok) {
        throw new Error(json.error);
      }
      return json.data;
    },
    isWrite ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS,
    isWrite ? WRITE_TIMEOUT_MESSAGE : READ_TIMEOUT_MESSAGE,
  );
}

export interface VaultSettings {
  vaultSpreadsheetId?: string;
}

export interface RawBankingRow {
  id: string;
  account_holder_name: string;
  bank_name: string;
  app_uuid?: string;
  account_no: string;
  ifsc: string;
  cif: string;
  username: string;
  password: string;
  transaction_password: string;
  profile_password: string;
  mpin: string;
  updated_at?: string;
}

export interface RawVaultAppRow {
  app_uuid: string;
  app_name: string;
  category: string;
  logo: string;
  app_link: string;
  username: string;
  password: string;
  two_factor_enabled: boolean;
  notes: string;
  updated_at?: string;
}

/**
 * An insurance policy as the REGISTER sees it.
 *
 * Deliberately narrower than vault's own row: the policy is a vault record, and
 * this app only needs a label, an amount and a due date to link a transaction
 * to it. No policy number, no nominee, no notes — widening this is how a
 * records app leaks into a money app.
 */
export interface RawInsuranceRow {
  id: string;
  plan_name: string;
  insurer: string;
  /** Linked person's name, or the free-text owner. Empty when neither is set. */
  holder: string;
  policy_type: string;
  premium_amount: number;
  premium_mode: string;
  premium_mode_label: string;
  /** 'active' | 'lapsed' | 'paid_up' | 'matured' — only active is linkable. */
  status: string;
  next_due: string;
  /** Negative when overdue. */
  days_until_due: number | null;
  monthly_cost: number;
}

export interface RawInsurancePremiumRow {
  id: string;
  policy_id: string;
  date: string;
  amount: number;
  note: string;
}

export interface RawSubscriptionRow {
  id: string;
  name: string;
  category: string;
  amount: number | string;
  currency: string;
  billing_cycle: string;
  start_date: string;
  end_date: string;
  autopay: boolean;
  status: string;
  payment_method: string;
  app_uuid?: string;
  notes: string;
  updated_at?: string;
}

export interface RawHolding {
  symbol: string;
  company: string;
  isin: string;
  qty: number;
  avgPrice: number;
  lastPrice: number;
  pnl: number;
  dayChangePct: number;
  synced: string;
}

/**
 * One account's lifetime balance, from the `summary` endpoint.
 *
 * Distinct from the monthly dashboard's per-account figures, which `acctFlows`
 * derives from a single cycle's rows — this one spans the whole book.
 */
export type AccountBalanceRow = {
  name: string
  kind: string
  usedFor: string
  closedOn: string | null
  inflow: number
  outflow: number
  balance: number
}

export type TrendPoint = { key: string; income: number; expense: number; savings: number; net: number }
export type SuggestionTone = 'green' | 'amber' | 'red' | 'navy'
export type Suggestion = { tone: SuggestionTone; title: string; detail: string }
export type LoanOutstanding = {
  id: string
  name: string
  kind: 'emi' | 'jewel' | 'cash'
  /** Total still payable to term — principal plus all future contracted interest. */
  outstanding: number
  /** Principal only. This is the basis every payoff/amortization figure uses. */
  principalOutstanding: number
  annualRate: number
  monthlyPayment: number
}
export type DashboardSummary = {
  monthKey: string
  cycle: { start: string; end: string; progress: number }
  trend: TrendPoint[]
  thisCycle: TrendPoint
  income: { avgIncome: number; avgExpense: number; surplus: number; sampleMonths: number }
  netWorth: {
    assets: { savings: number; gold: number; stocks: number; mutualFunds: number; total: number }
    liabilities: { emi: number; jewel: number; cash: number; total: number }
    net: number
  }
  committed: {
    emi: number
    subscriptions: number
    /** Active policies, monthly-normalised. Single-premium policies contribute 0. */
    insurance: number
    total: number
    /**
     * Due soon, across subscriptions and insurance. `daysLeft` may be NEGATIVE
     * for a premium: an unpaid one is overdue, not quietly renewed.
     */
    upcomingRenewals: {
      name: string
      amount: number
      dueDate: string
      daysLeft: number
      kind: 'subscription' | 'insurance'
      /** Account or card it is paid from, as entered; `''` when unknown. */
      paymentMethod?: string
      id?: string
    }[]
  }
  budget: { total: number; spent: number }
  /** All-time balance per payment account (opening balance + every transaction). */
  accounts: AccountBalanceRow[]
  loans: LoanOutstanding[]
  /** Money lent out and not yet repaid. Deliberately outside `netWorth`. */
  lending: {
    lent: number
    repaid: number
    outstanding: number
    books: { slug: string; lent: number; repaid: number; outstanding: number }[]
  }
  payoff: (LoanOutstanding & { order: number; closesInMonths: number })[]
  twelveMonth: { requiredMonthly: number; availableMonthly: number; shortfall: number; feasible: boolean }
  suggestions: Suggestion[]
  /**
   * Vault ID documents expired or expiring within 60 days (type, person and
   * date only). Absent from older snapshots and for orgs without the vault.
   */
  documentsExpiring?: { docUuid: string; docType: string; personName: string; expiry: string; daysLeft: number }[]
}

export const api = {
  invalidateCache,
  clearPersistentCache,
  init:          (month: string, year: string)   => get<InitData>('init', { month, year }),
  getDashboardSummary: (month: string, year: string, months = 6) =>
    get<DashboardSummary>('summary', { month, year, months: String(months) }),
  getData:       (month: string, year: string)  => get<Transaction[]>('getData', { month, year }),
  /** Every cycle's rows matching `q` (text or exact amount), newest first, at most 200. Read-only. */
  searchTransactions: (q: string) => get<SearchTxnRow[]>('searchTxns', { q }),
  /** Everything FinTracker holds for the active org (see `exportData` on the server). */
  exportData:    () => get<ExportPayload>('exportData'),
  addRow:        (p: Record<string, unknown>)   => addRowIdempotent(p),
  updateRow:     (p: Record<string, unknown>)   => post<boolean>({ action: 'updateRow', ...p }),
  deleteRow:     (month: string, year: string, id: string) => post<boolean>({ action: 'deleteRow', month, year, id }),
  saveBudget:        (budgets: Budget, opts?: { monthYear?: string; month?: string; year?: string }) =>
    post<boolean>({
      action: 'saveBudget',
      budgets,
      ...(opts?.monthYear !== undefined ? { monthYear: opts.monthYear } : {}),
      ...(opts?.month !== undefined ? { month: opts.month } : {}),
      ...(opts?.year !== undefined ? { year: opts.year } : {}),
    }),
  addBudgetEntry:    (name: string, amt: number, startMonth?: string | null, endMonth?: string | null) =>
    post<BudgetEntry>({
      action: 'addBudgetEntry',
      name,
      amt,
      ...(startMonth !== undefined ? { startMonth } : {}),
      ...(endMonth !== undefined ? { endMonth } : {}),
    }),
  updateBudgetEntry: (id: string, name: string, amt: number, startMonth?: string | null, endMonth?: string | null) =>
    post<boolean>({
      action: 'updateBudgetEntry',
      id,
      name,
      amt,
      ...(startMonth !== undefined ? { startMonth } : {}),
      ...(endMonth !== undefined ? { endMonth } : {}),
    }),
  deleteBudgetEntry: (id: string)                  => post<boolean>({ action: 'deleteBudgetEntry', id }),
  saveOpeningBal:(data: OpeningBal)             => post<boolean>({ action: 'saveOpeningBal', data }),
  getLending:    (sheetSlug?: string)          => get<RawLendingRow[]>('getEntries', { module: 'lending', sheetName: normalizeLendingSheetSlug(sheetSlug) }),
  addLending:    (p: Record<string, unknown>, sheetSlug?: string)  => post<string>({ module: 'lending', action: 'addEntry', sheetName: normalizeLendingSheetSlug(sheetSlug), ...p }),
  updateLending: (p: Record<string, unknown>, sheetSlug?: string)  => post<boolean>({ module: 'lending', action: 'updateEntry', sheetName: normalizeLendingSheetSlug(sheetSlug), ...p }),
  deleteLending: (id: string, sheetSlug?: string)                  => post<boolean>({ module: 'lending', action: 'deleteEntry', id, sheetName: normalizeLendingSheetSlug(sheetSlug) }),
  getSavings:    (sheetName?: string)          => get<RawSavingsRow[]>('getEntries', { module: 'savings', ...(sheetName && sheetName !== 'Savings' ? { sheetName } : {}) }),
  addSavings:    (p: Record<string, unknown>, sheetName?: string)  => post<string>({ module: 'savings', action: 'addEntry', ...(sheetName && sheetName !== 'Savings' ? { sheetName } : {}), ...p }),
  updateSavings: (p: Record<string, unknown>, sheetName?: string)  => post<boolean>({ module: 'savings', action: 'updateEntry', ...(sheetName && sheetName !== 'Savings' ? { sheetName } : {}), ...p }),
  deleteSavings: (id: string, sheetName?: string)                  => post<boolean>({ module: 'savings', action: 'deleteEntry', id, ...(sheetName && sheetName !== 'Savings' ? { sheetName } : {}) }),
  getGold:       ()                            => get<RawGoldRow[]>('getEntries', { module: 'gold' }),
  addGold:       (p: Record<string, unknown>)  => post<string>({ module: 'gold', action: 'addEntry', ...p }),
  updateGold:    (p: Record<string, unknown>)  => post<boolean>({ module: 'gold', action: 'updateEntry', ...p }),
  deleteGold:    (id: string)                  => post<boolean>({ module: 'gold', action: 'deleteEntry', id }),
  getGoldResources:  (type?: string)           => get<GoldResource[]>('getResources', { module: 'gold', ...(type && { type }) }),
  addGoldResource:   (p: Record<string, unknown>) => post<string>({ module: 'gold', action: 'addResource', ...p }),
  updateGoldResource:(p: Record<string, unknown>) => post<boolean>({ module: 'gold', action: 'updateResource', ...p }),
  deleteGoldResource:(id: string)              => post<boolean>({ module: 'gold', action: 'deleteResource', id }),
  getGoldHistory:    ()                           => get<RawGoldHistoryRow[]>('getHistory', { module: 'gold' }),
  addGoldHistory:    (p: Record<string, unknown>) => post<string>({ module: 'gold', action: 'addHistory', ...p }),
  updateGoldHistory: (p: Record<string, unknown>) => post<boolean>({ module: 'gold', action: 'updateHistory', ...p }),
  deleteGoldHistory: (id: string)                 => post<boolean>({ module: 'gold', action: 'deleteHistory', id }),
  getOtherInvestments:      ()                           => get<RawOtherInvestmentRow[]>('getEntries', { module: 'otherInvestments' }),
  addOtherInvestment:       (p: Record<string, unknown>) => post<string>({ module: 'otherInvestments', action: 'addInvestment', ...p }),
  updateOtherInvestment:    (p: Record<string, unknown>) => post<boolean>({ module: 'otherInvestments', action: 'updateInvestment', ...p }),
  deleteOtherInvestment:    (id: string)                 => post<boolean>({ module: 'otherInvestments', action: 'deleteInvestment', id }),
  getOtherInvestmentTxns:   ()                           => get<RawOtherInvestmentTxnRow[]>('getTxns', { module: 'otherInvestments' }),
  addOtherInvestmentTxn:    (p: Record<string, unknown>) => post<string>({ module: 'otherInvestments', action: 'addTxn', ...p }),
  updateOtherInvestmentTxn: (p: Record<string, unknown>) => post<boolean>({ module: 'otherInvestments', action: 'updateTxn', ...p }),
  deleteOtherInvestmentTxn: (id: string)                 => post<boolean>({ module: 'otherInvestments', action: 'deleteTxn', id }),
  getGoldLends:      ()                           => get<RawGoldLendRow[]>('getLends', { module: 'gold' }),
  addGoldLend:       (p: Record<string, unknown>) => post<string>({ module: 'gold', action: 'addLend', ...p }),
  updateGoldLend:    (p: Record<string, unknown>) => post<boolean>({ module: 'gold', action: 'updateLend', ...p }),
  deleteGoldLend:    (id: string)                 => post<boolean>({ module: 'gold', action: 'deleteLend', id }),
  getEmi:    ()                            => get<RawEmiRow[]>('getEntries', { module: 'loans' }),
  addEmi:    (p: Record<string, unknown>) => post<string>({ module: 'loans', action: 'addEntry', ...p }),
  updateEmi: (p: Record<string, unknown>) => post<boolean>({ module: 'loans', action: 'updateEntry', ...p }),
  deleteEmi: (id: string)                 => post<boolean>({ module: 'loans', action: 'deleteEntry', id }),
  getEmiHistory:    ()                           => get<RawEmiLoanHistoryRow[]>('getHistory', { module: 'loans', type: 'emi' }),
  addEmiHistory:    (p: Record<string, unknown>) => post<string>({ module: 'loans', action: 'addHistory', type: 'emi', ...p }),
  updateEmiHistory: (p: Record<string, unknown>) => post<boolean>({ module: 'loans', action: 'updateHistory', type: 'emi', ...p }),
  deleteEmiHistory: (id: string)                 => post<boolean>({ module: 'loans', action: 'deleteHistory', type: 'emi', id }),
  getJewelLoans:         ()                            => get<RawJewelLoanRow[]>('getEntries', { module: 'loans', type: 'jewel' }),
  addJewelLoan:          (p: Record<string, unknown>) => post<string>({ module: 'loans', action: 'addEntry', type: 'jewel', ...p }),
  updateJewelLoan:       (p: Record<string, unknown>) => post<boolean>({ module: 'loans', action: 'updateEntry', type: 'jewel', ...p }),
  deleteJewelLoan:       (id: string)                 => post<boolean>({ module: 'loans', action: 'deleteEntry', type: 'jewel', id }),
  getJewelLoanHistory:    ()                           => get<RawJewelLoanHistoryRow[]>('getHistory', { module: 'loans', type: 'jewel' }),
  addJewelLoanHistory:    (p: Record<string, unknown>) => post<string>({ module: 'loans', action: 'addHistory', type: 'jewel', ...p }),
  updateJewelLoanHistory: (p: Record<string, unknown>) => post<boolean>({ module: 'loans', action: 'updateHistory', type: 'jewel', ...p }),
  deleteJewelLoanHistory: (id: string)                 => post<boolean>({ module: 'loans', action: 'deleteHistory', type: 'jewel', id }),
  getCashLoans:          ()                            => get<RawCashLoanRow[]>('getEntries', { module: 'loans', type: 'cash' }),
  addCashLoan:           (p: Record<string, unknown>) => post<string>({ module: 'loans', action: 'addEntry', type: 'cash', ...p }),
  updateCashLoan:        (p: Record<string, unknown>) => post<boolean>({ module: 'loans', action: 'updateEntry', type: 'cash', ...p }),
  deleteCashLoan:        (id: string)                 => post<boolean>({ module: 'loans', action: 'deleteEntry', type: 'cash', id }),
  getCashLoanHistory:    ()                           => get<RawCashLoanHistoryRow[]>('getHistory', { module: 'loans', type: 'cash' }),
  addCashLoanHistory:    (p: Record<string, unknown>) => post<string>({ module: 'loans', action: 'addHistory', type: 'cash', ...p }),
  updateCashLoanHistory: (p: Record<string, unknown>) => post<boolean>({ module: 'loans', action: 'updateHistory', type: 'cash', ...p }),
  deleteCashLoanHistory: (id: string)                 => post<boolean>({ module: 'loans', action: 'deleteHistory', type: 'cash', id }),
  getProfile: () =>
    withReadTimeout(async signal => {
      const res = await fetch(`${new URL('/api/profile', window.location.origin)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
      });
      const text = await res.text();
      const json = JSON.parse(text) as ApiResponse<ProfileData>;
      if (!json.ok) {
        const err = new Error((json as { error?: string }).error || 'Profile request failed');
        throw err;
      }
      return json.data;
    }),

  getAccountsList: () => restJson<AccountRow[]>('/api/accounts-list'),

  saveAccount: async (data: AccountPayload) => {
    const { id, ...rest } = data;
    if (id) {
      await restJson<{ id: string }>('/api/accounts-list', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...rest }),
      });
    } else {
      await restJson<{ id: string }>('/api/accounts-list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(rest),
      });
    }
  },

  deleteAccount: (id: string) =>
    restJson<boolean>(`/api/accounts-list?id=${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getCreditSources: () => restJson<CreditSourceRow[]>('/api/credit-sources'),

  saveCreditSource: async (data: CreditSourcePayload) => {
    const { id, ...rest } = data;
    if (id) {
      await restJson<{ id: string }>('/api/credit-sources', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...rest }),
      });
    } else {
      await restJson<{ id: string }>('/api/credit-sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(rest),
      });
    }
  },

  deleteCreditSource: (id: string) =>
    restJson<boolean>(`/api/credit-sources?id=${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getSettings:   ()                            => get<GoldSettings>('get', { module: 'settings' }),
  saveSettings:  (p: Record<string, unknown>) => post<boolean>({ module: 'settings', action: 'save', ...p }),
  getVaultSettings: ()                      => get<VaultSettings>('get', { module: 'vault' }),
  saveVaultSettings:(p: Record<string, unknown>) => post<boolean>({ module: 'vault', action: 'save', ...p }),
  getBankingEntries: ()                       => get<RawBankingRow[]>('getEntries', { module: 'vault' }),
  getBankingEntry: (id: string)               => get<RawBankingRow>('getEntry', { module: 'vault', id }),
  addBankingEntry: async (p: Record<string, unknown>) => {
    const result = await post<string>({ module: 'vault', action: 'addEntry', ...p })
    invalidateCache({ action: 'getEntries', params: { module: 'vault' } })
    return result
  },
  updateBankingEntry: async (p: Record<string, unknown>) => {
    const result = await post<boolean>({ module: 'vault', action: 'updateEntry', ...p })
    invalidateCache({ action: 'getEntries', params: { module: 'vault' } })
    if (typeof p.id === 'string') invalidateCache({ action: 'getEntry', params: { module: 'vault', id: p.id } })
    return result
  },
  deleteBankingEntry: async (id: string) => {
    const result = await post<boolean>({ module: 'vault', action: 'deleteEntry', id })
    invalidateCache({ action: 'getEntries', params: { module: 'vault' } })
    invalidateCache({ action: 'getEntry', params: { module: 'vault', id } })
    return result
  },
  getApps: ()                               => get<RawVaultAppRow[]>('getApps', { module: 'vault' }),
  getApp: (appUuid: string)                 => get<RawVaultAppRow>('getApp', { module: 'vault', app_uuid: appUuid }),
  addApp: async (p: Record<string, unknown>) => {
    const result = await post<string>({ module: 'vault', action: 'addApp', ...p })
    invalidateCache({ action: 'getApps', params: { module: 'vault' } })
    return result
  },
  updateApp: async (p: Record<string, unknown>) => {
    const result = await post<boolean>({ module: 'vault', action: 'updateApp', ...p })
    invalidateCache({ action: 'getApps', params: { module: 'vault' } })
    if (typeof p.app_uuid === 'string') invalidateCache({ action: 'getApp', params: { module: 'vault', app_uuid: p.app_uuid } })
    return result
  },
  deleteApp: async (appUuid: string) => {
    const result = await post<boolean>({ module: 'vault', action: 'deleteApp', app_uuid: appUuid })
    invalidateCache({ action: 'getApps', params: { module: 'vault' } })
    invalidateCache({ action: 'getApp', params: { module: 'vault', app_uuid: appUuid } })
    return result
  },
  /**
   * Policies, read-only.
   *
   * Vault owns every policy write — the form, the persons join and the app link
   * all live there. The add/update/delete stubs that used to sit here targeted a
   * module this app has never implemented and returned 400 on every call.
   */
  getInsuranceEntries: () => get<RawInsuranceRow[]>('getEntries', { module: 'insurance' }),
  getInsurancePremiums: (policyId?: string) =>
    get<RawInsurancePremiumRow[]>('getPremiums', { module: 'insurance', ...(policyId ? { policy_id: policyId } : {}) }),
  getSubscriptionEntries: ()                   => get<RawSubscriptionRow[]>('getEntries', { module: 'subscriptions' }),
  getSubscriptionCharges: ()                   => get<RawSubscriptionChargeRow[]>('getCharges', { module: 'subscriptions' }),
  addSubscriptionEntry: async (p: Record<string, unknown>) => {
    const result = await post<string>({ module: 'subscriptions', action: 'addEntry', ...p })
    invalidateCache({ action: 'getEntries', params: { module: 'subscriptions' } })
    return result
  },
  updateSubscriptionEntry: async (p: Record<string, unknown>) => {
    const result = await post<boolean>({ module: 'subscriptions', action: 'updateEntry', ...p })
    invalidateCache({ action: 'getEntries', params: { module: 'subscriptions' } })
    return result
  },
  deleteSubscriptionEntry: async (id: string) => {
    const result = await post<boolean>({ module: 'subscriptions', action: 'deleteEntry', id })
    invalidateCache({ action: 'getEntries', params: { module: 'subscriptions' } })
    invalidateCache({ action: 'getCharges', params: { module: 'subscriptions' } })
    return result
  },
  addSubscriptionCharge: async (p: Record<string, unknown>) => {
    const result = await post<string>({ module: 'subscriptions', action: 'addCharge', ...p })
    invalidateCache({ action: 'getCharges', params: { module: 'subscriptions' } })
    return result
  },
  updateSubscriptionCharge: async (p: Record<string, unknown>) => {
    const result = await post<boolean>({ module: 'subscriptions', action: 'updateCharge', ...p })
    invalidateCache({ action: 'getCharges', params: { module: 'subscriptions' } })
    return result
  },
  deleteSubscriptionCharge: async (id: string) => {
    const result = await post<boolean>({ module: 'subscriptions', action: 'deleteCharge', id })
    invalidateCache({ action: 'getCharges', params: { module: 'subscriptions' } })
    return result
  },
  getIntegrationStatus: (provider: string) =>
    get<IntegrationTokenStatus>('getTokenStatus', { module: 'integrations', provider }, { cache: false }),
  connectIntegration: async (provider: string) => {
    const { url, redirectUri } = await get<{ url: string; redirectUri?: string }>(
      'getAuthUrl',
      { module: 'integrations', provider },
      { cache: false },
    );
    if (!url?.startsWith('http')) {
      throw new Error('Invalid authorization URL from server');
    }
    if (redirectUri) {
      try {
        sessionStorage.setItem('ft_integration_oauth_redirect', redirectUri);
      } catch {
        /* ignore */
      }
      if (DEBUG) {
        console.log('[integrations] Register this redirect URL in Upstox Developer → Apps:', redirectUri);
      }
    }
    window.location.assign(url);
  },
  disconnectIntegration: (provider: string) =>
    post<boolean>({ module: 'integrations', action: 'disconnect', provider }),
  /** @deprecated Use getIntegrationStatus('upstox') */
  getTokenStatus: () => get<IntegrationTokenStatus>('getTokenStatus', { module: 'integrations', provider: 'upstox' }, { cache: false }),
  /** @deprecated Use connectIntegration('upstox') */
  getUpstoxAuthUrl: async () => {
    const { url } = await get<{ url: string }>('getAuthUrl', { module: 'integrations', provider: 'upstox' }, { cache: false });
    window.location.href = url;
  },
  /** @deprecated Use disconnectIntegration('upstox') */
  clearUpstoxAuth: () => post<boolean>({ module: 'integrations', action: 'disconnect', provider: 'upstox' }),
  getStocks:      ()                           => get<RawHolding[]>('getHoldings', { module: 'stocks' }),
  syncStocks:     ()                           => post<{ count: number; syncedAt?: string; providers?: string[] }>({ module: 'stocks', action: 'sync' }, { timeoutMs: SYNC_TIMEOUT_MS }),
  getMutualFunds: ()                           => get<RawHolding[]>('getHoldings', { module: 'mutualfunds' }),
  syncMutualFunds: ()                          => post<{ count: number; syncedAt?: string; providers?: string[] }>({ module: 'mutualfunds', action: 'sync' }, { timeoutMs: SYNC_TIMEOUT_MS }),
  syncPortfolio: () =>
    post<{
      stocks: { count: number; syncedAt: string; providers: string[] }
      mutualFunds: { count: number; syncedAt: string; providers: string[] }
    }>({ module: 'integrations', action: 'syncPortfolio' }, { timeoutMs: SYNC_TIMEOUT_MS }),
  configure:     (expensesSheetId: string, assetsSheetId?: string) => post<boolean>({ action: 'configure', expensesSheetId, assetsSheetId }),
  ensureMonth:   (month: string, year: string)  => post<boolean>({ action: 'ensureMonth', month, year }),
  gemini:        (system: string, prompt: string, forceTool?: boolean) => post<string>({ action: 'gemini', system, prompt, forceTool }),
};
