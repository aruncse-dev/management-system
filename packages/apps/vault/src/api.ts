import { Budget, BudgetEntry, MonthRef, OpeningBal, Transaction } from './types';
import { API_URL } from './constants';

type ApiResponse<T> =
  | { ok: true; data: T; traceId?: string; debug?: Record<string, unknown> }
  | { ok: false; error: string; code?: string; traceId?: string; [extra: string]: unknown };

/**
 * An error answer from the API, keeping its HTTP status and machine `code`
 * (`locked`, `signed_out`, `no_org`, `person_in_use`, …) so callers can react
 * to the reason, not the wording.
 */
export class ApiError extends Error {
  status: number
  code?: string
  traceId?: string
  details: Record<string, unknown>
  constructor(message: string, status: number, code?: string, traceId?: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.traceId = traceId
    this.details = details
  }
}

export function isLockedError(e: unknown): boolean {
  return e instanceof ApiError && e.code === 'locked'
}

const SIGNED_OUT_RELOAD_KEY = 'vault_signed_out_reload_at'

/**
 * The server ended this session (signed out, or the account was made
 * inactive). Forget the "signed in last time" hint and reload, so the auth
 * gate asks the server again and shows the sign-in card. Guarded so a server
 * that keeps answering 401 cannot reload-loop the page.
 */
function handleSignedOut() {
  if (typeof window === 'undefined') return
  try {
    const last = Number(window.sessionStorage.getItem(SIGNED_OUT_RELOAD_KEY) || 0)
    if (Date.now() - last < 15_000) return
    window.sessionStorage.setItem(SIGNED_OUT_RELOAD_KEY, String(Date.now()))
    window.localStorage.removeItem('ft_auth_hint_vault')
  } catch {
    /* storage blocked — still reload */
  }
  window.location.reload()
}

// App API base comes from config.ts (default: same-origin /api)
const BASE = API_URL;
const DEBUG = process.env.NEXT_PUBLIC_DEBUG === 'true';

function generateTraceId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Reads give up after this long. On a phone resuming from the background the
 * first request can stall instead of failing; without a cap the page spins
 * forever.
 */
const READ_TIMEOUT_MS = 20000

/**
 * Writes give up after this long too, so a save spinner cannot hang for ever
 * on a weak signal. The message says the save may still have landed — a
 * timed-out POST is not proof it failed — so the user reloads before retrying
 * rather than adding a duplicate.
 */
const WRITE_TIMEOUT_MS = 20000

/**
 * Run a read (request AND body) under one timeout. The body read is inside the
 * window so a stalled download is caught too, and the timer is always cleared.
 */
async function withReadTimeout<T>(run: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
  const ctrl = typeof AbortController === 'undefined' ? null : new AbortController()
  const timer = ctrl ? setTimeout(() => ctrl.abort(), READ_TIMEOUT_MS) : undefined
  try {
    return await run(ctrl?.signal)
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new Error('Request timed out — check your connection and try again.')
    }
    throw e
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function parseResponse<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (text.trim().startsWith('<')) {
    const isLoginPage = text.includes('accounts.google.com');
    throw new Error(
      isLoginPage
        ? 'Received a sign-in page instead of API JSON — sign in to the app and ensure /api routes are reachable.'
        : 'Unexpected HTML from API — check NEXT_PUBLIC_API_URL, server logs, and DATABASE_URL.',
    );
  }
  let json: ApiResponse<T>;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ApiError(`Unexpected answer from the server (${res.status}).`, res.status);
  }
  if (!json.ok) {
    const { ok: _ok, error, code, traceId, ...details } = json;
    if (code === 'signed_out') handleSignedOut();
    throw new ApiError(String(error || `Request failed (${res.status})`), res.status, code, traceId, details);
  }
  if (DEBUG) {
    const msg: any = { traceId: json.traceId };
    if (json.debug) msg.debug = json.debug;
    console.log('[API Trace]', msg);
  }
  return json.data;
}

const GET_CACHE_TTL_MS = 60_000;

type CacheEntry = { at: number; data: unknown };
const getCache = new Map<string, CacheEntry>();
const inflightGets = new Map<string, Promise<unknown>>();
/** Bumped on every invalidation; a response from an older generation is not cached. */
let cacheGeneration = 0;

function cacheKey(action: string, params: Record<string, string>) {
  const sorted = Object.entries(params).sort(([a], [b]) => a.localeCompare(b));
  return `${action}\0${JSON.stringify(sorted)}`;
}

/**
 * Drop every cached insurance read.
 *
 * Policies and premiums are one fact split across two endpoints: recording a
 * payment changes the policy's due date and paid count as well as the ledger.
 * Invalidating only the endpoint that was written would leave the 60s GET cache
 * serving a stale due date right after the user paid it.
 *
 * `getPremiums` is called both with and without a `policy_id`, so it is matched
 * by action alone rather than by an exact param set.
 */
/**
 * Drop every cached GET for a module. Persons and documents mutations never
 * invalidated, so the list re-read its 60s cache and an add/edit/delete looked
 * like it had not happened.
 */
function invalidateModule(module: string) {
  const needle = JSON.stringify(['module', module])
  for (const key of [...getCache.keys()]) {
    if (key.includes(needle)) getCache.delete(key)
  }
  // A read already in flight started before this write; let it finish for its
  // caller, but never let it refill the cache or be reused.
  for (const key of [...inflightGets.keys()]) {
    if (key.includes(needle)) inflightGets.delete(key)
  }
  cacheGeneration += 1
}

function invalidateInsurance() {
  invalidateCache({ action: 'getEntries', params: { module: 'insurance' } });
  invalidateCache({ action: 'getPremiums' });
}

function invalidateCache(matcher?: { action?: string; params?: Record<string, string> }) {
  cacheGeneration += 1;
  if (!matcher) {
    getCache.clear();
    return;
  }
  const prefix = matcher.action ? `${matcher.action}\0` : '';
  const paramKey = matcher.params ? JSON.stringify(Object.entries(matcher.params).sort()) : null;
  for (const key of [...getCache.keys()]) {
    if (matcher.action && !key.startsWith(prefix)) continue;
    if (paramKey && !key.includes(paramKey)) continue;
    getCache.delete(key);
  }
}

function clearPersistentCache() {
  // No persistent cache in client anymore.
}

async function get<T>(
  action: string,
  params: Record<string, string> = {},
  options: { cache?: boolean } = {}
): Promise<T> {
  const useCache = options.cache !== false;
  const key = cacheKey(action, params);

  if (useCache) {
    const hit = getCache.get(key);
    if (hit && Date.now() - hit.at < GET_CACHE_TTL_MS) {
      return hit.data as T;
    }
    const pending = inflightGets.get(key);
    if (pending) return pending as Promise<T>;
  }

  const startedGen = cacheGeneration;
  const run = (async () => {
    const url = new URL(BASE, window.location.origin);
    const traceId = generateTraceId();
    url.searchParams.set('action', action);
    url.searchParams.set('traceId', traceId);
    if (DEBUG) url.searchParams.set('debug', 'true');
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
    const data = await withReadTimeout(async signal =>
      parseResponse<T>(await fetch(url.toString(), { credentials: 'same-origin', redirect: 'follow', cache: 'no-store', signal })),
    )
    if (useCache && startedGen === cacheGeneration) {
      getCache.set(key, { at: Date.now(), data });
    }
    return data;
  })();

  if (useCache) {
    inflightGets.set(key, run);
    try {
      return await run;
    } finally {
      if (inflightGets.get(key) === run) inflightGets.delete(key);
    }
  }

  return run;
}

async function post<T>(body: Record<string, unknown>): Promise<T> {
  const traceId = generateTraceId();
  const payload = {
    ...body,
    traceId,
    ...(DEBUG && { debug: true }),
  };
  const ctrl = typeof AbortController === 'undefined' ? null : new AbortController();
  const timer = ctrl ? setTimeout(() => ctrl.abort(), WRITE_TIMEOUT_MS) : undefined;
  try {
    const res = await fetch(BASE, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      redirect: 'follow',
      cache: 'no-store',
      signal: ctrl?.signal,
    });
    return await parseResponse<T>(res);
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new ApiError(
        'No answer from the server after 20 seconds — check your connection. It may still have saved, so reload before trying again.',
        0,
        'timeout',
      );
    }
    throw e;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface InitData {
  months: MonthRef[];
  budget: Budget;
  openingBal: OpeningBal;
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
  account: string;
  accountName?: string;
  amount: number | string;
  desc: string;
  type: string;
  toAccount?: string;
  toAccountName?: string;
}

export interface RawGoldRow {
  id: string;
  name: string;
  weight_g: number | string;
  pavan: number | string;
  person: string;
  location: string;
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

export interface GoldSettings {
  goldRate: number;
  loansSpreadsheetId?: string;
  emiSheetName?: string;
  expensesSheetId?: string;
  assetsSheetId?: string;
}


/** Banking secrets: never in a list answer, only via `revealField`. */
export const BANK_SECRET_FIELDS = [
  'account_no',
  'cif',
  'username',
  'password',
  'transaction_password',
  'profile_password',
  'mpin',
] as const;
export type BankSecretField = (typeof BANK_SECRET_FIELDS)[number];

export const APP_SECRET_FIELDS = ['username', 'password'] as const;
export type AppSecretField = (typeof APP_SECRET_FIELDS)[number];

/** A banking entry as lists show it: which secrets are set, never their values. */
export interface RawBankingRow {
  id: string;
  account_holder_name: string;
  bank_name: string;
  app_uuid?: string;
  ifsc: string;
  /** Last four digits of the account number, '' when unset or too short. */
  account_no_last4: string;
  has_account_no: boolean;
  has_cif: boolean;
  has_username: boolean;
  has_password: boolean;
  has_transaction_password: boolean;
  has_profile_password: boolean;
  has_mpin: boolean;
  updated_at?: string;
}

/** An app as lists show it: whether a username/password is saved, never the values. */
export interface RawVaultAppRow {
  app_uuid: string;
  app_name: string;
  category: string;
  logo: string;
  app_link: string;
  has_username: boolean;
  has_password: boolean;
  two_factor_enabled: boolean;
  notes: string;
  updated_at?: string;
}

/** How a person delete check answers. */
export interface PersonDeleteCheck {
  in_use: boolean;
  links: { documents: number; policies: number; covered: number; nominee: number };
  message: string;
}

export interface RawInsuranceRow {
  id: string;
  policy_type: string;
  plan_name: string;
  insurer: string;
  app_uuid?: string;
  policy_number: string;
  policy_owner: string;
  premium_amount: number | string;
  premium_mode: string;
  payment_method: string;
  policy_term: string;
  issue_date: string;
  maturity_date: string;
  sum_assured: number | string;
  cash_value: number | string;
  nominee_name: string;
  notes: string;
  updated_at?: string;
  person_uuid?: string;
  /** 'active' | 'lapsed' | 'paid_up' | 'matured' */
  status: string;
  premium_mode_label: string;
  /** Premiums paid before row-level tracking existed; ADDED to the ledger rows. */
  paid_premiums_opening: number;
  /** opening + ledger rows. Display only — the due date never uses it once a row exists. */
  paid_count: number;
  /** Rupees in the ledger. Never a spend figure — premiums are mirrors of transactions. */
  paid_total: number;
  last_paid_on: string;
  next_due: string;
  /** Negative when overdue. */
  days_until_due: number | null;
  monthly_cost: number;
  /** `persons.uuid` of everyone this policy covers. Empty for a single-life policy. */
  member_uuids: string[];
  /** `persons.uuid` of the nominees — who gets paid, not who is covered. */
  nominee_uuids: string[];
  /** Years of premiums when it differs from the policy term; null = regular pay. */
  premium_payment_term_years: number | null;
  /** The end date is a renewal, not an ending — health and motor cover roll over. */
  renews: boolean;
  /** E-card or policy pack link. */
  ecard_url: string;
  /** Premiums payable over the paying term; null when the policy renews forever. */
  premiums_total: number | null;
  /** Left over the term, or left in the current year when it renews. */
  premiums_remaining: number | null;
  /** Progress as one string, e.g. `16 / 192`. */
  premiums_progress: string;
  /** When the final premium falls due; empty when it renews. */
  last_payable_on: string;
}

export interface RawInsurancePremiumRow {
  id: string;
  policy_id: string;
  date: string;
  amount: number;
  note: string;
  /** Created from a transaction — read-only here, deletable to unlink. */
  mirrored: boolean;
}

export interface PersonRow {
  person_uuid: string;
  name: string;
  relation: string;
  dob: string;
  gender: string;
  notes: string;
  created_at?: string;
  updated_at?: string;
}

export interface DocumentRow {
  doc_uuid: string;
  person_uuid: string;
  doc_type: string;
  doc_number: string;
  drive_url: string;
  expiry: string;
  notes: string;
  created_at?: string;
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

export const api = {
  invalidateCache,
  clearPersistentCache,
  init:          ()                              => get<InitData>('init'),
  getData:       (month: string, year: string)  => get<Transaction[]>('getData', { month, year }),
  addRow:        (p: Record<string, unknown>)   => post<string>({ action: 'addRow', ...p }),
  updateRow:     (p: Record<string, unknown>)   => post<boolean>({ action: 'updateRow', ...p }),
  deleteRow:     (month: string, year: string, id: string) => post<boolean>({ action: 'deleteRow', month, year, id }),
  saveBudget:        (budgets: Budget)              => post<boolean>({ action: 'saveBudget', budgets }),
  addBudgetEntry:    (name: string, amt: number)   => post<BudgetEntry>({ action: 'addBudgetEntry', name, amt }),
  updateBudgetEntry: (id: string, name: string, amt: number) => post<boolean>({ action: 'updateBudgetEntry', id, name, amt }),
  deleteBudgetEntry: (id: string)                  => post<boolean>({ action: 'deleteBudgetEntry', id }),
  saveOpeningBal:(data: OpeningBal)             => post<boolean>({ action: 'saveOpeningBal', data }),
  getLending:    (sheetName?: string)          => get<RawLendingRow[]>('getEntries', { module: 'lending', ...(sheetName && sheetName !== 'Lending' && { sheetName }) }),
  addLending:    (p: Record<string, unknown>, sheetName?: string)  => post<string>({ module: 'lending', action: 'addEntry', ...(sheetName && sheetName !== 'Lending' && { sheetName }), ...p }),
  updateLending: (p: Record<string, unknown>, sheetName?: string)  => post<boolean>({ module: 'lending', action: 'updateEntry', ...(sheetName && sheetName !== 'Lending' && { sheetName }), ...p }),
  deleteLending: (id: string, sheetName?: string)                  => post<boolean>({ module: 'lending', action: 'deleteEntry', id, ...(sheetName && sheetName !== 'Lending' && { sheetName }) }),
  getSavings:    (sheetName?: string)          => get<RawSavingsRow[]>('getEntries', { module: 'savings', ...(sheetName && sheetName !== 'Savings' ? { sheetName } : {}) }),
  addSavings:    (p: Record<string, unknown>, sheetName?: string)  => post<string>({ module: 'savings', action: 'addEntry', ...(sheetName && sheetName !== 'Savings' ? { sheetName } : {}), ...p }),
  updateSavings: (p: Record<string, unknown>, sheetName?: string)  => post<boolean>({ module: 'savings', action: 'updateEntry', ...(sheetName && sheetName !== 'Savings' ? { sheetName } : {}), ...p }),
  deleteSavings: (id: string, sheetName?: string)                  => post<boolean>({ module: 'savings', action: 'deleteEntry', id, ...(sheetName && sheetName !== 'Savings' ? { sheetName } : {}) }),
  getGold:       ()                            => get<RawGoldRow[]>('getEntries', { module: 'gold' }),
  addGold:       (p: Record<string, unknown>)  => post<string>({ module: 'gold', action: 'addEntry', ...p }),
  updateGold:    (p: Record<string, unknown>)  => post<boolean>({ module: 'gold', action: 'updateEntry', ...p }),
  deleteGold:    (id: string)                  => post<boolean>({ module: 'gold', action: 'deleteEntry', id }),
  getGoldHistory:    ()                           => get<RawGoldHistoryRow[]>('getHistory', { module: 'gold' }),
  addGoldHistory:    (p: Record<string, unknown>) => post<string>({ module: 'gold', action: 'addHistory', ...p }),
  updateGoldHistory: (p: Record<string, unknown>) => post<{ success: boolean }>({ module: 'gold', action: 'updateHistory', ...p }),
  deleteGoldHistory: (id: string)                 => post<{ success: boolean }>({ module: 'gold', action: 'deleteHistory', id }),
  getEmi:    ()                            => get<RawEmiRow[]>('getEntries', { module: 'loans' }),
  addEmi:    (p: Record<string, unknown>) => post<string>({ module: 'loans', action: 'addEntry', ...p }),
  updateEmi: (p: Record<string, unknown>) => post<boolean>({ module: 'loans', action: 'updateEntry', ...p }),
  deleteEmi: (id: string)                 => post<boolean>({ module: 'loans', action: 'deleteEntry', id }),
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
  deleteCashLoanHistory: (id: string)                 => post<boolean>({ module: 'loans', action: 'deleteHistory', type: 'cash', id }),
  getSettings:   ()                            => get<GoldSettings>('get', { module: 'settings' }),
  saveSettings:  (p: Record<string, unknown>) => post<boolean>({ module: 'settings', action: 'save', ...p }),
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
  /** One secret of one record. Never cached; needs an unlock (else ApiError code `locked`). */
  revealField: (kind: 'bank' | 'app', id: string, field: BankSecretField | AppSecretField) =>
    post<{ value: string }>({ module: 'vault', action: 'revealField', kind, id, field }),
  /** Every vault record, decrypted, for the encrypted backup. Needs an unlock. */
  exportAll: () => post<Record<string, unknown>>({ module: 'vault', action: 'exportAll' }),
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
  getInsuranceEntries: ()                   => get<RawInsuranceRow[]>('getEntries', { module: 'insurance' }),
  getInsurancePremiums: (policyId?: string) =>
    get<RawInsurancePremiumRow[]>('getPremiums', { module: 'insurance', ...(policyId ? { policy_id: policyId } : {}) }),
  addInsuranceEntry: async (p: Record<string, unknown>) => {
    const result = await post<string>({ module: 'insurance', action: 'addEntry', ...p })
    invalidateInsurance()
    return result
  },
  updateInsuranceEntry: async (p: Record<string, unknown>) => {
    const result = await post<boolean>({ module: 'insurance', action: 'updateEntry', ...p })
    invalidateInsurance()
    if (typeof p.id === 'string') invalidateCache({ action: 'getEntry', params: { module: 'insurance', id: p.id } })
    return result
  },
  deleteInsuranceEntry: async (id: string) => {
    const result = await post<boolean>({ module: 'insurance', action: 'deleteEntry', id })
    invalidateInsurance()
    invalidateCache({ action: 'getEntry', params: { module: 'insurance', id } })
    return result
  },
  addInsurancePremium: async (p: Record<string, unknown>) => {
    const result = await post<string>({ module: 'insurance', action: 'addPremium', ...p })
    invalidateInsurance()
    return result
  },
  updateInsurancePremium: async (p: Record<string, unknown>) => {
    const result = await post<boolean>({ module: 'insurance', action: 'updatePremium', ...p })
    invalidateInsurance()
    return result
  },
  deleteInsurancePremium: async (id: string) => {
    const result = await post<boolean>({ module: 'insurance', action: 'deletePremium', id })
    invalidateInsurance()
    return result
  },
  getPersons: () => get<PersonRow[]>('getEntries', { module: 'persons' }),
  getPerson: (personUuid: string) => get<PersonRow>('getEntry', { module: 'persons', person_uuid: personUuid }),
  addPerson: async (p: Record<string, unknown>) => {
    const result = await post<string>({ module: 'persons', action: 'addEntry', ...p })
    invalidateModule('persons')
    return result
  },
  updatePerson: async (p: Record<string, unknown>) => {
    const result = await post<boolean>({ module: 'persons', action: 'updateEntry', ...p })
    invalidateModule('persons')
    return result
  },
  checkDeletePerson: (personUuid: string) =>
    post<PersonDeleteCheck>({ module: 'persons', action: 'deleteEntry', person_uuid: personUuid, check_only: true }),
  deletePerson: async (personUuid: string) => {
    const result = await post<boolean>({ module: 'persons', action: 'deleteEntry', person_uuid: personUuid })
    invalidateModule('persons')
    return result
  },

  getDocuments: (personUuid?: string) =>
    get<DocumentRow[]>('getEntries', { module: 'documents', ...(personUuid ? { person_uuid: personUuid } : {}) }),
  addDocument: async (p: Record<string, unknown>) => {
    const result = await post<string>({ module: 'documents', action: 'addEntry', ...p })
    invalidateModule('documents')
    return result
  },
  updateDocument: async (p: Record<string, unknown>) => {
    const result = await post<boolean>({ module: 'documents', action: 'updateEntry', ...p })
    invalidateModule('documents')
    return result
  },
  deleteDocument: async (docUuid: string) => {
    const result = await post<boolean>({ module: 'documents', action: 'deleteEntry', doc_uuid: docUuid })
    invalidateModule('documents')
    return result
  },

  getTokenStatus: ()                           => get<{ hasToken: boolean; tokenType?: string; hasAccessToken?: boolean; hasExtendedToken?: boolean; hasRefreshToken?: boolean; accessTokenExpiry?: string; extendedTokenExpiry?: string; expired?: boolean }>('getTokenStatus', { module: 'stocks' }, { cache: false }),
  getUpstoxAuthUrl: ()                         => get<{ authUrl: string }>('getAuthUrl', { module: 'stocks' }, { cache: false }),
  setUpstoxToken: (token: string)              => post<boolean>({ module: 'stocks', action: 'setToken', token }),
  clearUpstoxAuth: ()                          => post<boolean>({ module: 'stocks', action: 'resetAuth' }),
  getStocks:      ()                           => get<RawHolding[]>('getHoldings', { module: 'stocks' }),
  syncStocks:     ()                           => post<{ count: number }>({ module: 'stocks', action: 'sync' }),
  getMutualFunds: ()                           => get<RawHolding[]>('getHoldings', { module: 'mutualfunds' }),
  syncMutualFunds: ()                          => post<{ count: number }>({ module: 'mutualfunds', action: 'sync' }),
  configure:     (expensesSheetId: string, assetsSheetId?: string) => post<boolean>({ action: 'configure', expensesSheetId, assetsSheetId }),
  ensureMonth:   (month: string, year: string)  => post<boolean>({ action: 'ensureMonth', month, year }),
  gemini:        (system: string, prompt: string, forceTool?: boolean) => post<string>({ action: 'gemini', system, prompt, forceTool }),
};
