/**
 * Where to go after sign-in: `?next=` only if it is a path on this site.
 *
 * `next.startsWith('/')` alone let `//evil.example` (and `/\evil.example`,
 * which browsers read as `//`) through, and `router.replace` sends those to
 * another site — a phishing hop straight off the admin sign-in page.
 */
export function safeNextPath(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return fallback
  const base = 'https://same-origin.invalid'
  try {
    const url = new URL(raw, base)
    if (url.origin !== base) return fallback
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return fallback
  }
}
