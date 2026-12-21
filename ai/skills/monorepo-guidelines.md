# Monorepo Guidelines

Turborepo + pnpm workspaces. All packages under `packages/`.

---

## Package structure

```
packages/
  apps/
    fintracker/   # expense tracking, investments, gold, loans, subscriptions (port 3000)
    vault/        # banking, insurance, passwords, persons, documents (port 3001)
    staff/        # attendance, staff management (port 3002)
    admin/        # org/user/integration management (port 3003)
  shared/
    db/           # @fintracker-vault/db  — Drizzle ORM + all DB query helpers
    auth/         # @fintracker-vault/auth — iron-session, Google OAuth, middleware
    ui/           # @fintracker-vault/ui  — shared React components
    config/       # @fintracker-vault/config — app menus catalog, env helpers
    utils/        # @fintracker-vault/utils — formatters, calculators, validators
    types/        # @fintracker-vault/types — shared domain TypeScript types
  tools/
    configs/eslint-config
    scripts/
```

---

## Cross-package imports

Always use `@fintracker-vault/*` aliases — never relative paths that cross package boundaries:

```ts
// Good
import { getDb } from '@fintracker-vault/db'
import { KpiCard } from '@fintracker-vault/ui'

// Bad
import { getDb } from '../../../shared/db/src'
```

Aliases are defined in the root `tsconfig.json`.

---

## Building shared packages

After editing `@fintracker-vault/ui` or `@fintracker-vault/auth`, rebuild before running apps:

```bash
pnpm --filter @fintracker-vault/ui build
pnpm --filter @fintracker-vault/auth build
```

Consumers import from `dist/` — stale builds cause silent runtime errors.

---

## Adding a new Next.js app

1. Copy `next.config.js` from an existing app — especially `getGoogleAuthEnv(__dirname)` and `transpilePackages`
2. List every `@fintracker-vault/*` package consumed in `transpilePackages`
3. Mirror the top-level `outputFileTracingRoot` from existing apps (Next 15 moved it out of `experimental`)
4. Create `middleware.ts` using `createFtMiddleware()` from `@fintracker-vault/auth/middleware`, with a literal `config.matcher` copied from an existing app (Next 15 fails the build on a spread or imported matcher)
5. Add a `dev:<app>` script to root `package.json`

---

## Dependency versions and overrides

Versions touched by the Dec 2026 security upgrade are pinned exactly (no `^`/`~`): `next`, `eslint-config-next`, `drizzle-orm`, `drizzle-kit`, `postcss`, `@modelcontextprotocol/sdk`, `zod`. Keep `next` identical across all apps and `@fintracker-vault/auth`.

Root `package.json` → `pnpm.overrides` (keep this list short; drop an entry once upstream ships the fix):

| Override | Why |
|---|---|
| `next>postcss: 8.5.35` | Next 15.5.x pins `postcss@8.4.31`, which is affected by GHSA-6g55-p6wh-862q and GHSA-r28c-9q8g-f849 (high), GHSA-qx2v-qp2m-jg93 and GHSA-fxqj-rqcc-2cmp (moderate), and pulls `nanoid` < 3.3.18 (GHSA-xwg4-73v4-xw9w, GHSA-28wg-ghj8-5hjv, GHSA-2v37-7h3g-55p8) and `source-map-js` < 1.2.2 (GHSA-68fv-2mgg-jv7q). 8.5.x is a drop-in minor; Next only uses it at build time. |

Check with `pnpm audit --prod` after any dependency change.

---

## Global CSS rule

Only import or define global CSS in:
- `src/pages/_app.tsx`
- `src/pages/_document.tsx`

Never add `@import` or global styles inside page components or layout files.

---

## Type-check before pushing

```bash
pnpm type-check
```

Run from repo root. Must pass before opening a PR. Covers all apps and packages.
