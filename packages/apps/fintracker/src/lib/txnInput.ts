/**
 * Input checks for register writes (`addRow` / `updateRow`).
 *
 * Kept pure — no database, no request — so the rules can be exercised on their
 * own. The register is the highest-volume write path in the app and used to
 * take whatever arrived: `parseFloat` turned "1,200" into 1 and "abc" into 0,
 * any string became a type (a lower-case "expense" then fell out of every
 * total), and an impossible date reached Postgres as a bare 500.
 */
import { moneyAmount } from '@fintracker-vault/utils'
import { isoDate } from '../utils'

/** Plain decimal: `1200`, `1200.5`, `.5`. */
const PLAIN = /^(?:\d+(?:\.\d+)?|\.\d+)$/
/** Western grouping: `1,200`, `12,345,678.90`. */
const GROUPED_WESTERN = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/
/** Indian grouping: `1,20,000`, `12,34,567.50`. */
const GROUPED_INDIAN = /^\d{1,2}(?:,\d{2})*,\d{3}(?:\.\d+)?$/

/**
 * A positive, finite money amount, or null.
 *
 * Commas are stripped only when the whole string is a correctly grouped
 * number, so `1,200` is 1200 but `1,2,00`, `12,00` or `1200abc` are refused
 * rather than guessed at.
 */
export function parseTxnAmount(v: unknown): number | null {
  if (typeof v === 'number') {
    const s = moneyAmount(v)
    return s === null ? null : Number(s)
  }
  if (typeof v !== 'string') return null
  const t = v.trim()
  let digits: string
  if (PLAIN.test(t)) digits = t
  else if (GROUPED_WESTERN.test(t) || GROUPED_INDIAN.test(t)) digits = t.replace(/,/g, '')
  else return null
  const s = moneyAmount(digits)
  return s === null ? null : Number(s)
}

export const TXN_TYPES = ['Expense', 'Income', 'Transfer'] as const
export type TxnType = (typeof TXN_TYPES)[number] | 'Savings'

/**
 * Canonical type, case-insensitively, or null.
 *
 * Missing means Expense, as it always has. `Savings` is a legacy type some old
 * rows still carry; the totals count it, so an edit of such a row may keep it
 * (`allowLegacySavings`), but no new row is created with it.
 */
export function normalizeTxnType(v: unknown, allowLegacySavings = false): TxnType | null {
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return 'Expense'
  if (typeof v !== 'string') return null
  const k = v.trim().toLowerCase()
  const hit = TXN_TYPES.find(t => t.toLowerCase() === k)
  if (hit) return hit
  if (allowLegacySavings && k === 'savings') return 'Savings'
  return null
}

export type TxnInput = {
  iso: string
  amount: number
  type: TxnType
  category: string
  mode: string
}

/**
 * Validate the core fields of a register write. Errors are written for the
 * person typing, since the form shows them as they are.
 */
export function readTxnInput(
  body: Record<string, unknown>,
  opts: { allowLegacySavings?: boolean } = {},
): { ok: true; value: TxnInput } | { ok: false; error: string } {
  const dateUi = typeof body.date === 'string' ? body.date.trim() : ''
  if (!dateUi) return { ok: false, error: 'Date is required' }
  const iso = isoDate(dateUi)
  if (!iso) return { ok: false, error: `"${dateUi.slice(0, 20)}" is not a real date` }

  const amount = parseTxnAmount(body.a)
  if (amount === null) return { ok: false, error: 'Amount must be a number greater than 0' }

  const type = normalizeTxnType(body.t, opts.allowLegacySavings)
  if (!type) return { ok: false, error: 'Type must be Expense, Income or Transfer' }

  // Checked trimmed but stored as sent: balances and budgets match these by
  // exact name, so quietly trimming could detach a row from its account.
  let category = typeof body.c === 'string' ? body.c : ''
  // The form files every transfer under "Transfer"; a caller that left it
  // blank means the same thing.
  if (!category.trim() && type === 'Transfer') category = 'Transfer'
  if (!category.trim()) return { ok: false, error: 'Category is required' }

  const mode = typeof body.m === 'string' ? body.m : ''
  if (!mode.trim()) return { ok: false, error: 'Mode / account is required' }

  return { ok: true, value: { iso, amount, type, category, mode } }
}
