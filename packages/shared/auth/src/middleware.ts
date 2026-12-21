import type { SessionOptions } from 'iron-session'
import { getIronSession } from 'iron-session'
import { NextRequest, NextResponse } from 'next/server'
import type { FtAdminSessionData, FtSessionData } from './session'
import type { GetFtSessionOptions } from './session'

const SESSION_SETUP_MESSAGE =
  'Server auth misconfigured: set SESSION_SECRET (32+ random characters, e.g. openssl rand -base64 32) in packages/apps/<app>/.env.local (gitignored). See CLAUDE.md.'

export function stripTrailingSlash(p: string): string {
  if (p.length > 1 && p.endsWith('/')) return p.slice(0, -1)
  return p
}

/** Re-issue the cookie at most once a day so the 7-day window follows activity. */
const SESSION_SLIDE_AFTER_MS = 24 * 60 * 60 * 1000

/**
 * Extend a live session on use.
 *
 * The cookie has a fixed 7-day `maxAge` and nothing ever re-issued it, so a
 * daily user was still signed out every seventh day. Saving on each request
 * would rewrite the cookie on every asset fetch, so we only re-save once the
 * stamp is a day old.
 */
async function slideSession(session: FtSessionData & { save: () => Promise<void> }): Promise<void> {
  const last = typeof session.authedAt === 'number' ? session.authedAt : 0
  if (Date.now() - last < SESSION_SLIDE_AFTER_MS) return
  session.authedAt = Date.now()
  try {
    await session.save()
  } catch {
    // A failed refresh must never break the request; the old cookie still works.
  }
}

export function defaultIsPublicPath(pathname: string): boolean {
  if (pathname === '/') return true
  if (pathname.startsWith('/api/auth/')) return true
  // The service worker must load without a session, or a signed-out device
  // could never install (or update) it.
  if (pathname === '/sw.js') return true
  // Static page that only reads this device's own launch log; it must open
  // even when the session or the app itself is the thing that is stuck.
  if (pathname === '/launch-log.html') return true
  // Static files by extension — never under /api, where a dynamic route
  // (e.g. admin's /api/admin/users/[email]) would otherwise skip this check
  // for `…/x.json`.
  if (pathname.startsWith('/api/')) return false
  if (/\.(svg|png|jpg|jpeg|gif|webp|ico|json|txt|webmanifest)$/i.test(pathname)) return true
  return false
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * A state-changing /api request whose `Origin` names another site.
 *
 * The session cookie is SameSite=Lax, which already keeps it off cross-site
 * POSTs; this is the second lock (older browsers, a same-site sibling app, and
 * login CSRF on /api/auth/google, which needs no cookie at all). A request
 * without an Origin header (curl, some older clients) is left to SameSite.
 */
export function isCrossOriginWrite(request: NextRequest): boolean {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return false
  const p = request.nextUrl.pathname
  if (p !== '/api' && !p.startsWith('/api/')) return false
  const origin = request.headers.get('origin')
  if (!origin) return false
  if (origin === 'null') return true
  const host = (request.headers.get('x-forwarded-host') || request.headers.get('host') || request.nextUrl.host)
    .split(',')[0]
    .trim()
    .toLowerCase()
  try {
    return new URL(origin).host.toLowerCase() !== host
  } catch {
    return true
  }
}

export type CreateFtMiddlewareOptions = {
  getSessionOptions: GetFtSessionOptions
  /** If pathname matches these (case-insensitive) and URL casing differs, 308 redirect to lowercase */
  lowercaseRoutes?: Set<string>
  isPublicPath?: (pathname: string) => boolean
  /**
   * Where to send an unauthenticated page request. Defaults to `/`.
   *
   * For fintracker, vault and staff `/` *is* the login screen, so the default
   * is right. Admin is different: its `/` is a bare redirect stub pointing at
   * `/admin/orgs` and the real login lives at `/admin/login`. Sending an
   * unauthenticated visitor to `/` there produced an infinite redirect —
   * `/` → `/admin/orgs` → `/?next=/admin/orgs` → `/` — which made the whole
   * console unreachable.
   *
   * Must be public per `isPublicPath`, or the redirect target bounces too.
   */
  loginPath?: string
  /**
   * Optional separate session for a platform admin area (`/admin`, `/api/admin/*`).
   * Requires `isPublicPath` to include `/admin/login` and `isPublicAdminApi` for auth endpoints.
   */
  adminConsole?: {
    getAdminSessionOptions: GetFtSessionOptions
    isPublicAdminApi: (pathname: string, method: string) => boolean
  }
}

export function createFtMiddleware(options: CreateFtMiddlewareOptions) {
  const isPublicPath = options.isPublicPath ?? defaultIsPublicPath
  const { getSessionOptions, lowercaseRoutes, adminConsole } = options
  const loginPath = options.loginPath ?? '/'

  return async function middleware(request: NextRequest): Promise<NextResponse> {
    const pathnameRaw = request.nextUrl.pathname

    if (pathnameRaw.startsWith('/_next')) {
      return NextResponse.next()
    }

    if (lowercaseRoutes && lowercaseRoutes.size > 0) {
      const pathname = stripTrailingSlash(pathnameRaw)
      const lower = pathname.toLowerCase()
      if (lowercaseRoutes.has(lower) && pathnameRaw !== lower) {
        const url = request.nextUrl.clone()
        url.pathname = lower
        return NextResponse.redirect(url, 308)
      }
    }

    if (isCrossOriginWrite(request)) {
      return NextResponse.json({ ok: false, error: 'Cross-site request refused' }, { status: 403 })
    }

    if (isPublicPath(pathnameRaw)) {
      return NextResponse.next()
    }

    if (adminConsole) {
      const { getAdminSessionOptions, isPublicAdminApi } = adminConsole
      const method = request.method

      if (pathnameRaw.startsWith('/api/admin/')) {
        if (isPublicAdminApi(pathnameRaw, method)) {
          return NextResponse.next()
        }
        let adminOpts: SessionOptions
        try {
          adminOpts = getAdminSessionOptions()
        } catch {
          if (process.env.NODE_ENV === 'development') {
            // eslint-disable-next-line no-console
            console.error('[@fintracker-vault/auth] Admin SESSION_SECRET missing or invalid.')
            return NextResponse.json({ ok: false, error: SESSION_SETUP_MESSAGE }, { status: 503 })
          }
          return NextResponse.next()
        }
        const adminRes = NextResponse.next()
        const adminSession = await getIronSession<FtAdminSessionData>(request, adminRes, adminOpts)
        const adminAuthed = Boolean(adminSession.authedAt && adminSession.email)
        if (!adminAuthed) {
          return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
        }
        return adminRes
      }

      if (pathnameRaw === '/admin' || pathnameRaw.startsWith('/admin/')) {
        let adminOpts: SessionOptions
        try {
          adminOpts = getAdminSessionOptions()
        } catch {
          return NextResponse.next()
        }
        const adminRes = NextResponse.next()
        const adminSession = await getIronSession<FtAdminSessionData>(request, adminRes, adminOpts)
        const adminAuthed = Boolean(adminSession.authedAt && adminSession.email)
        if (!adminAuthed) {
          const url = request.nextUrl.clone()
          url.pathname = '/admin/login'
          url.searchParams.set('next', pathnameRaw)
          return NextResponse.redirect(url)
        }
        return adminRes
      }
    }

    let sessionOpts: SessionOptions
    try {
      sessionOpts = getSessionOptions()
    } catch {
      // eslint-disable-next-line no-console
      console.error('[@fintracker-vault/auth] SESSION_SECRET missing or shorter than 32 characters.')
      // Fail closed: no API call goes through without a session check. (It used
      // to pass straight on in production and rely on each handler throwing.)
      if (pathnameRaw === '/api' || pathnameRaw.startsWith('/api/')) {
        return NextResponse.json(
          {
            ok: false,
            error: process.env.NODE_ENV === 'development' ? SESSION_SETUP_MESSAGE : 'Server auth is not configured.',
          },
          { status: 503 },
        )
      }
      return NextResponse.next()
    }

    const res = NextResponse.next()
    const session = await getIronSession<FtSessionData>(request, res, sessionOpts)

    if (pathnameRaw.startsWith('/api/')) {
      if (!session.email) {
        return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
      }
      await slideSession(session)
      return res
    }

    if (!session.email) {
      const url = request.nextUrl.clone()
      url.pathname = loginPath
      // Keep where they were headed so an expiry doesn't also lose their place.
      // Compared against `loginPath`, not `/`: sending `?next=` back to the page
      // we are already redirecting to just makes the login bounce to itself.
      url.search =
        pathnameRaw && pathnameRaw !== loginPath
          ? `?next=${encodeURIComponent(pathnameRaw + request.nextUrl.search)}`
          : ''
      return NextResponse.redirect(url)
    }

    await slideSession(session)
    return res
  }
}

// Each app's `src/middleware.ts` declares its own literal `config.matcher`:
// Next 15 rejects a matcher built from an imported constant.
