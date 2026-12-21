/**
 * Text for an unexpected server error that is safe to send to the browser.
 *
 * In production the real error (database driver text, table and column names,
 * provider responses) stays in the server log only; the caller logs it before
 * answering. In development the real text is returned to help debugging.
 */
export function publicError(e: unknown, fallback: string): string {
  if (process.env.NODE_ENV === 'production') return fallback
  return e instanceof Error && e.message ? e.message : fallback
}
