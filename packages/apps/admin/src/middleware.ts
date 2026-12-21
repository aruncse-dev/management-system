import { createFtMiddleware, defaultIsPublicPath } from '@fintracker-vault/auth/middleware'
import { getSessionOptions } from './lib/session'

const LOWERCASE_ROUTES = new Set(['/admin'])

function isPublicPath(pathname: string) {
  if (defaultIsPublicPath(pathname)) return true
  if (pathname === '/admin/login') return true
  if (pathname.startsWith('/api/admin/auth/')) return true
  return false
}

export const middleware = createFtMiddleware({
  getSessionOptions,
  lowercaseRoutes: LOWERCASE_ROUTES,
  isPublicPath,
  // Admin's `/` is a redirect stub, not a login screen — see `loginPath`.
  loginPath: '/admin/login',
})

// Must be a literal: Next 15 statically reads `config` and fails the build on a
// spread or an imported constant (Next 14 silently ignored it and ran on every path).
// Static chunks and images never need the session check.
export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
}
