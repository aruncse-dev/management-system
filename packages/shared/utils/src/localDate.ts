/**
 * `YYYY-MM-DD` for a moment in the *local* time zone.
 *
 * `Date#toISOString()` renders UTC, so between midnight and 05:30 IST it still
 * says yesterday. Every "defaults to today" field must go through this instead.
 */
export function localIsoDate(d: Date = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** The family's time zone. Servers run in UTC, so "today" must be asked for in this zone. */
export const INDIA_TIME_ZONE = 'Asia/Kolkata'

/**
 * `YYYY-MM-DD` for a moment as seen in `timeZone` (default Asia/Kolkata).
 *
 * Unlike `localIsoDate`, this does not depend on the machine's zone: on a UTC
 * server between 00:00 and 05:30 IST it still says today, not yesterday.
 */
export function isoDateInZone(d: Date = new Date(), timeZone: string = INDIA_TIME_ZONE): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d)
    const get = (t: string) => parts.find(p => p.type === t)?.value ?? ''
    const y = get('year')
    const m = get('month')
    const day = get('day')
    if (y && m && day) return `${y}-${m}-${day}`
  } catch {
    /* Intl without time-zone data: fall back to the fixed IST offset below. */
  }
  // India has no daylight saving, so a fixed +05:30 is exact for the default zone.
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10)
}

/** Today's date in India, `YYYY-MM-DD`. */
export function indiaToday(now: Date = new Date()): string {
  return isoDateInZone(now, INDIA_TIME_ZONE)
}

/** Whole days from `fromIso` to `toIso` (both `YYYY-MM-DD`); negative when `toIso` is earlier. */
export function daysBetweenIsoDates(fromIso: string, toIso: string): number {
  const parse = (s: string) => {
    const [y, m, d] = s.split('-').map(Number)
    return Date.UTC(y, (m || 1) - 1, d || 1)
  }
  return Math.round((parse(toIso) - parse(fromIso)) / 86_400_000)
}
