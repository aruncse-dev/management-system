import { ACCOUNTS, ALL_CR, MNS } from '@fintracker-vault/config';

export function isAccountMode(m: string): m is typeof ACCOUNTS[number] {
  return (ACCOUNTS as readonly string[]).includes(m);
}

export function isCrMode(m: string): boolean {
  return (ALL_CR as readonly string[]).includes(m);
}

/** Trimmed non-empty string, or null. */
export function reqText(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : '';
  return s ? s : null;
}

/** Largest value `numeric(12,2)` can hold: 12 digits total, 2 after the point. */
export const MAX_MONEY = 9_999_999_999.99;

/**
 * A money amount as a storable string, or null when unusable.
 *
 * `num()` turns unparseable input into 0 and lets negatives through, so "abc"
 * booked a ₹0 row and a negative booked a debt that ran the wrong way — both
 * silently, since nothing downstream re-checks.
 *
 * Shared rather than app-private because the quick-add parser has to make the
 * same judgement before it puts a number in the form, and a second copy would
 * be a second place for the rule to drift.
 */
export function moneyAmount(v: unknown): string | null {
  if (typeof v === 'boolean' || v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  if (!Number.isFinite(n) || n <= 0 || n > MAX_MONEY) return null;
  return String(Math.round(n * 100) / 100);
}

/**
 * Strict `yyyy-mm-dd`, or null.
 *
 * `date` columns reject anything else with a driver error that surfaces as a
 * bare 500, so the shape is checked before it reaches Postgres. Distinct from
 * `isoDate`, which converts the legacy `dd-MMM-yy` display format.
 */
export function strictIsoDate(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  // `new Date('2026-02-31')` rolls over to 3 March instead of failing, so the
  // parse alone let impossible days through to Postgres. Round-trip instead.
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? s : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a canonical 8-4-4-4-12 hex UUID (any version). */
export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/**
 * A random v4 UUID made on the device.
 *
 * Lets the client name a new row before it is saved, so a retried save is the
 * same row rather than a second copy. `crypto.randomUUID` only exists in
 * secure contexts (https, localhost); a dev server opened over plain http on
 * the LAN falls back to `getRandomValues`, which is available everywhere.
 */
export function newClientId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function currentMonthYear(): { month: string; year: string } {
  const now = new Date();
  const cycleDay = 19;
  let mi = now.getMonth();
  let yr = now.getFullYear();
  if (now.getDate() >= cycleDay) {
    mi = (mi + 1) % 12;
    if (mi === 0) yr++;
  }
  return { month: MNS[mi], year: String(yr) };
}
