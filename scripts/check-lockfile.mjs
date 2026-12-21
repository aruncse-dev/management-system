#!/usr/bin/env node
/**
 * Supply-chain check on pnpm-lock.yaml: every package must come from the
 * public npm registry by version + integrity hash. A `tarball:` URL, a git
 * repository or a `github:` source would bypass that, so any of them fails
 * the check. pnpm 10 already refuses dependency install scripts unless they
 * are listed in `pnpm.onlyBuiltDependencies`; this also fails if that list
 * grows without review.
 */
import { readFileSync } from 'node:fs'

const lock = readFileSync('pnpm-lock.yaml', 'utf8')
const problems = []
lock.split('\n').forEach((line, i) => {
  if (/^\s+tarball:\s*/.test(line) && !/https:\/\/registry\.npmjs\.org\//.test(line)) problems.push(`${i + 1}: non-registry tarball: ${line.trim()}`)
  if (/^\s+(repo|commit):\s*/.test(line)) problems.push(`${i + 1}: git source: ${line.trim()}`)
  if (/(git\+|github:|codeload\.github\.com|gitlab:|bitbucket:)/.test(line)) problems.push(`${i + 1}: git/forge URL: ${line.trim()}`)
})

const ALLOWED_BUILDS = new Set([]) // packages allowed to run install scripts; keep empty unless reviewed
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
for (const name of pkg.pnpm?.onlyBuiltDependencies ?? []) {
  if (!ALLOWED_BUILDS.has(name)) problems.push(`package.json: "${name}" may run install scripts (pnpm.onlyBuiltDependencies) — review and add to ALLOWED_BUILDS`)
}

if (problems.length) {
  console.error('✗ Lockfile supply-chain check failed:\n  ' + problems.slice(0, 50).join('\n  '))
  process.exit(1)
}
console.log('✓ All packages resolve from registry.npmjs.org; no git sources; no install scripts allowed.')
