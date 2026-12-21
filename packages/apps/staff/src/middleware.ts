import { createFtMiddleware } from '@fintracker-vault/auth/middleware'
import { getSessionOptions } from './lib/session'

export const middleware = createFtMiddleware({
  getSessionOptions,
})

// Must be a literal: Next 15 statically reads `config` and fails the build on a
// spread or an imported constant (Next 14 silently ignored it and ran on every path).
// Static chunks and images never need the session check.
export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
}
