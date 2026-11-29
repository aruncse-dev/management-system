/**
 * How old the gold rate is. The rate is typed by hand in Settings, and every
 * gold value on screen is grams × that rate — so a value is only as current as
 * the rate, and it should say so.
 */
export const GOLD_RATE_STALE_DAYS = 7

export type GoldRateAge = {
  /** "Rate as of 12 Nov" (with the year when it is not this year), or null when never dated. */
  asOf: string | null
  /** Whole days since it was saved; null when never dated. */
  days: number | null
  /** Older than a week, or never dated. */
  stale: boolean
}

export function goldRateAge(updatedAt: string | null | undefined, now = new Date()): GoldRateAge {
  const t = updatedAt ? Date.parse(updatedAt) : NaN
  if (!Number.isFinite(t)) return { asOf: null, days: null, stale: true }
  const d = new Date(t)
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.max(0, Math.round((startOf(now) - startOf(d)) / 86_400_000))
  const opts: Intl.DateTimeFormatOptions =
    d.getFullYear() === now.getFullYear() ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }
  return { asOf: `Rate as of ${d.toLocaleDateString('en-IN', opts)}`, days, stale: days > GOLD_RATE_STALE_DAYS }
}
