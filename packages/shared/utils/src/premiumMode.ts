/**
 * Insurance premium mode math.
 *
 * A premium mode is *almost* a billing cycle, which is why this file leans on
 * `subscriptionCycle.ts` rather than copying it — that copying is exactly how
 * the subscription cycle math drifted into two disagreeing implementations
 * before it was unified.
 *
 * The one place they genuinely differ is `single`. A single-premium policy has
 * no period and no next due date, so it cannot be a `BillingCycle`:
 * `MONTHS_PER_CYCLE` and `addCycle` would have no honest answer for it. It
 * lives here instead, in a superset type, and every function below is explicit
 * about what it means.
 *
 * The other difference is what "overdue" means — see `nextPremiumDue`.
 */

import {
  type BillingCycle,
  MONTHS_PER_CYCLE,
  normalizeToMonthly,
  parseLocalDate,
} from './subscriptionCycle'

/** Every recurring mode is also a `BillingCycle`; `single` is the exception. */
export type PremiumMode = 'monthly' | 'quarterly' | 'half_yearly' | 'yearly' | 'single'

export const PREMIUM_MODES: readonly PremiumMode[] = [
  'monthly',
  'quarterly',
  'half_yearly',
  'yearly',
  'single',
]

export const PREMIUM_MODE_LABELS: Record<PremiumMode, string> = {
  monthly: 'Monthly',
  quarterly: 'Quarterly',
  half_yearly: 'Half-Yearly',
  yearly: 'Yearly',
  single: 'Single Premium',
}

/**
 * Aliases seen in real `premium_mode` values.
 *
 * The column has always been free text typed into an open field, so the same
 * mode arrives spelled several ways. Separator normalisation is handled by
 * `parseBillingCycle`; this map covers the cases that are different *words*.
 */
const PREMIUM_MODE_ALIASES: Record<string, PremiumMode> = {
  annual: 'yearly',
  annually: 'yearly',
  year: 'yearly',
  month: 'monthly',
  quarter: 'quarterly',
  semi_annual: 'half_yearly',
  semi_annually: 'half_yearly',
  halfyearly: 'half_yearly',
  single_premium: 'single',
  one_time: 'single',
  onetime: 'single',
  lump_sum: 'single',
  lumpsum: 'single',
}

/**
 * Strict parse — returns `null` rather than guessing.
 *
 * Same contract as `parseBillingCycle`: a mode nobody can read must not be
 * silently costed as monthly. Callers decide what an unknown mode means.
 */
export function parsePremiumMode(raw: string): PremiumMode | null {
  const c = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  if (!c) return null
  if ((PREMIUM_MODES as readonly string[]).includes(c)) return c as PremiumMode
  return PREMIUM_MODE_ALIASES[c] ?? null
}

/** Display label for a raw stored value, falling back to the raw text. */
export function premiumModeLabel(raw: string): string {
  const mode = parsePremiumMode(raw)
  return mode ? PREMIUM_MODE_LABELS[mode] : String(raw ?? '').trim()
}

/**
 * The billing cycle a mode bills on, or `null` when it does not recur.
 *
 * `single` is the only `null` for a *readable* mode — that is the whole reason
 * this function exists rather than callers casting the string.
 */
export function premiumModeToBillingCycle(mode: PremiumMode | null): BillingCycle | null {
  if (!mode || mode === 'single') return null
  return mode
}

/**
 * Cost per month, or 0 when there is no recurring cost.
 *
 * A single premium contributes **0** to a monthly commitment: it is one payment
 * that already happened (or will happen once), not money leaving every month.
 * Pricing it as monthly would inflate `/overview`'s committed total forever.
 * An unreadable mode also returns 0, for the same reason `normalizeToMonthly`
 * does — a row nobody can price must not be folded into a total as if it were
 * monthly.
 */
export function monthlyPremiumCost(amount: number, rawMode: string): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0
  const cycle = premiumModeToBillingCycle(parsePremiumMode(rawMode))
  if (!cycle) return 0
  return normalizeToMonthly(amount, cycle)
}

function daysInMonth(year: number, month0: number): number {
  return new Date(year, month0 + 1, 0).getDate()
}

/**
 * `months` calendar months after `anchor`, keeping the anchor's day of month
 * and clamping it to the month's last day.
 *
 * Always measured from the ANCHOR, never stepped from the previous result:
 * stepping turns 31-Jan → 28-Feb → 28-Mar and the policy drifts off its real
 * due day for ever. `Date#setMonth` is worse still — 31-Jan + 1 month is
 * 3-Mar. Anchored, the 31st reads 28/29-Feb, 31-Mar, 30-Apr, 31-May.
 */
export function addMonthsAnchored(anchor: Date, months: number): Date {
  const total = anchor.getMonth() + months
  const year = anchor.getFullYear() + Math.floor(total / 12)
  const month0 = ((total % 12) + 12) % 12
  return new Date(year, month0, Math.min(anchor.getDate(), daysInMonth(year, month0)))
}

/** The `k`th premium date (k = 0 is the issue date), anchored to the issue date. */
export function premiumCycleDate(issue: Date, cycle: BillingCycle, k: number): Date {
  return addMonthsAnchored(issue, k * (MONTHS_PER_CYCLE[cycle] || 0))
}

/** Index of the last premium date on or before `date`; -1 when `date` is before the issue date. */
function cycleIndexOnOrBefore(issue: Date, cycle: BillingCycle, date: Date): number {
  const per = MONTHS_PER_CYCLE[cycle]
  if (!per) return -1
  const monthsApart = (date.getFullYear() - issue.getFullYear()) * 12 + (date.getMonth() - issue.getMonth())
  let k = Math.floor(monthsApart / per)
  while (premiumCycleDate(issue, cycle, k + 1) <= date) k += 1
  while (k >= 0 && premiumCycleDate(issue, cycle, k) > date) k -= 1
  return Math.max(-1, k)
}

export interface NextPremiumDueOpts {
  /** Policy issue date — the schedule anchor. */
  issueDate?: string | null
  maturityDate?: string | null
  /** Raw `insurance.premium_mode`. */
  premiumMode: string
  /** Premiums paid before row-level tracking existed. See `paid_premiums_opening`. */
  paidPremiumsOpening?: number
  /** Date of the most recent ledger row, or null when the ledger is empty. */
  lastPaidOn?: string | null
  /**
   * How many premium rows the ledger holds. Together with the opening count it
   * says how many premiums have been paid; see `nextPremiumDue` for how it is
   * reconciled with `lastPaidOn`. Omitted: the date alone decides.
   */
  paidLedgerCount?: number
  /**
   * Years of premiums, when that differs from the policy term.
   *
   * Null for a regular-pay plan, where premiums run to maturity.
   */
  premiumPaymentTermYears?: number | null
  /**
   * The end date is a renewal rather than an ending.
   *
   * Health and motor cover roll over yearly, so the schedule must not stop at
   * `maturityDate`.
   */
  renews?: boolean
}

/**
 * The next premium due date, or `null` when there isn't one.
 *
 * Deliberately **not** `nextRenewal()` from `subscriptionCycle.ts`. That
 * function rolls forward past a lapse — right for a subscription, because the
 * vendor charges whether you look or not. A premium is the opposite: if you
 * did not pay it, it is *overdue*, not quietly renewed. So this returns a date
 * in the past and lets the caller show a negative `daysUntil`.
 *
 * Every due date is a cycle date anchored to the ISSUE DATE (its anniversary
 * day each month/quarter/half/year, clamped at month end). It used to be
 * "last paid + one cycle", so a premium due 21-May but paid in the grace
 * period on 10-Jun moved every later due date to the 10th — reminders then
 * came after the real due date, which is how a policy lapses.
 *
 * Which cycle the latest payment settled:
 *  - normally the one due on or before the payment day (paid on time, or late
 *    within the grace period) → next due is the cycle after it;
 *  - the upcoming one when it was paid early — the payment is past the grace
 *    period, nearer the next cycle date than the previous one, AND the paid
 *    count (opening + ledger rows) agrees that it is ahead. Both must agree, so a duplicate ledger row
 *    alone can never skip a due date, and an undercount only ever makes the
 *    reminder come early, never late.
 *
 * No ledger rows yet: the opening count says how many cycles are settled.
 */
export function nextPremiumDue(opts: NextPremiumDueOpts): Date | null {
  const mode = parsePremiumMode(opts.premiumMode)
  const issue = parseLocalDate(opts.issueDate ?? null)
  const lastPaid = parseLocalDate(opts.lastPaidOn ?? null)
  const opening = Number.isFinite(opts.paidPremiumsOpening)
    ? Math.max(0, Math.floor(Number(opts.paidPremiumsOpening)))
    : 0

  // A single premium is due once. Once anything is recorded against it — an
  // opening count or a ledger row — there is nothing further to pay.
  if (mode === 'single') {
    if (opening > 0 || lastPaid) return null
    return issue
  }

  const cycle = premiumModeToBillingCycle(mode)
  // No readable cycle, or no anchor to count from: the UI says so rather than
  // inventing a date.
  if (!cycle || !issue || !MONTHS_PER_CYCLE[cycle]) return null

  let nextIdx: number
  if (lastPaid) {
    const k = cycleIndexOnOrBefore(issue, cycle, lastPaid)
    const prevDate = k >= 0 ? premiumCycleDate(issue, cycle, k) : null
    const upcoming = premiumCycleDate(issue, cycle, k + 1)
    const daysSincePrev = prevDate ? (lastPaid.getTime() - prevDate.getTime()) / 86_400_000 : Infinity
    const daysToNext = (upcoming.getTime() - lastPaid.getTime()) / 86_400_000
    // Inside the grace period (IRDAI: 15 days monthly, 30 otherwise) a payment
    // always belongs to the cycle just gone.
    const graceDays = cycle === 'monthly' ? 15 : 30
    const looksEarly = daysSincePrev > graceDays && daysToNext < daysSincePrev
    const ledger = Number(opts.paidLedgerCount)
    // Without a count, never jump ahead: an early reminder is safe, a late one is not.
    const countSaysAhead = Number.isFinite(ledger) && opening + Math.max(0, ledger) >= k + 2
    nextIdx = looksEarly && countSaysAhead ? k + 2 : k + 1
  } else {
    nextIdx = opening
  }

  // Premiums stop at the END of the paying term, not at maturity. A limited-pay
  // plan ("pay 16, covered 25") is still active for nine more years.
  //
  // Counted in premiums rather than compared as dates: 16 years of monthly
  // premiums from 21-May-2025 is exactly 192 payments (index 0…191), the last
  // on 21-Apr-2041. A 193rd on 21-May-2041 is not owed.
  const payTerm = Number(opts.premiumPaymentTermYears)
  if (Number.isFinite(payTerm) && payTerm > 0) {
    const total = Math.round(payTerm * (12 / MONTHS_PER_CYCLE[cycle]))
    if (nextIdx >= total) return null
  }

  const due = premiumCycleDate(issue, cycle, nextIdx)

  // A renewing policy has no maturity to clamp against — its end date is the
  // date it rolls over, so the schedule carries straight through it.
  if (opts.renews) return due

  // Nothing is owed on or after maturity: the policy pays out that day.
  const maturity = parseLocalDate(opts.maturityDate ?? null)
  if (maturity && due >= maturity) return null

  return due
}



/** Premiums per policy year, from the mode. `single` pays once, so 1. */
function premiumsPerYear(cycle: BillingCycle | null, mode: PremiumMode | null): number | null {
  if (mode === 'single') return 1
  if (!cycle) return null
  const months = MONTHS_PER_CYCLE[cycle]
  // Weekly is not a premium mode, but guard rather than divide by zero.
  return months ? 12 / months : null
}

export type PremiumProgress = {
  /** How many premiums fall in one policy year. */
  perYear: number
  /**
   * Total premiums payable over the paying term.
   *
   * Null when the policy renews indefinitely — health cover has no final
   * premium, so counting toward one would be inventing an end.
   */
  total: number | null
  paid: number
  /**
   * Premiums still to pay: over the whole term for a policy that ends, or over
   * the CURRENT YEAR for one that renews.
   */
  remaining: number | null
  /** When the last premium falls due. Null for a renewing policy. */
  lastPayableOn: Date | null
}

/**
 * How far through its premiums a policy is.
 *
 * Three shapes, because "how many left" is a different question for each:
 *
 *   limited pay   16 years monthly = 192 premiums, ending 2041 — a real finish
 *   regular pay   premiums run to maturity, so the term is the policy term
 *   renewing      no end at all, so the useful count is "left this year"
 *
 * Returns nulls rather than guesses when the term cannot be worked out — a
 * policy with no dates should show nothing, not a confident zero.
 */
export function premiumProgress(opts: {
  issueDate?: string | null
  maturityDate?: string | null
  premiumMode: string
  premiumPaymentTermYears?: number | null
  renews?: boolean
  paidCount?: number
}): PremiumProgress {
  const mode = parsePremiumMode(opts.premiumMode)
  const cycle = premiumModeToBillingCycle(mode)
  const perYear = premiumsPerYear(cycle, mode)
  const paid = Number.isFinite(opts.paidCount) ? Math.max(0, Number(opts.paidCount)) : 0

  if (!perYear) return { perYear: 0, total: null, paid, remaining: null, lastPayableOn: null }

  if (mode === 'single') {
    return {
      perYear: 1,
      total: 1,
      paid,
      remaining: paid > 0 ? 0 : 1,
      lastPayableOn: parseLocalDate(opts.issueDate ?? null),
    }
  }

  // A renewing policy never finishes, so the only honest count is how many are
  // left before it rolls over. `% perYear` restarts it at each renewal.
  if (opts.renews) {
    return {
      perYear,
      total: null,
      paid,
      remaining: perYear - (paid % perYear),
      lastPayableOn: null,
    }
  }

  const issue = parseLocalDate(opts.issueDate ?? null)
  const maturity = parseLocalDate(opts.maturityDate ?? null)
  const declaredTerm = Number(opts.premiumPaymentTermYears)

  // Prefer the stated paying term; otherwise premiums run to maturity.
  const termYears =
    Number.isFinite(declaredTerm) && declaredTerm > 0
      ? declaredTerm
      : issue && maturity
        ? Math.round((maturity.getTime() - issue.getTime()) / (365.2425 * 86_400_000))
        : null

  if (!termYears || termYears <= 0 || !issue) {
    return { perYear, total: null, paid, remaining: null, lastPayableOn: null }
  }

  const total = Math.round(termYears * perYear)
  // The paying term is exclusive of its end anniversary, so the final premium
  // falls one cycle before it — the same boundary `nextPremiumDue` clamps on.
  const lastPayableOn = premiumCycleDate(issue, cycle!, total - 1)

  return { perYear, total, paid, remaining: Math.max(0, total - paid), lastPayableOn }
}

/**
 * Progress as one short string: `16 / 192`.
 *
 * A renewing policy counts within the current year instead — it has no total to
 * count toward — so twelve paid reads `0 / 12`, a fresh year rather than a
 * finished one. Formatting lives here so the two apps cannot word it
 * differently.
 */
export function premiumProgressLabel(g: PremiumProgress): string {
  if (g.total !== null) return `${g.paid} / ${g.total}`
  if (g.remaining !== null) return `${g.perYear - g.remaining} / ${g.perYear}`
  return String(g.paid)
}
