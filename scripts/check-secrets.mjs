#!/usr/bin/env node
/**
 * Fails if a tracked (or staged) file contains something that looks like a
 * real credential. The repository is public: a committed database password or
 * session secret is readable by anyone, including in git history, so the only
 * safe place for secrets is Vercel's environment settings.
 *
 * Usage:
 *   node scripts/check-secrets.mjs            # every tracked file
 *   node scripts/check-secrets.mjs --staged   # only what is about to be committed
 *
 * Placeholders such as <password>, PASSWORD, xxxx or "your-…" are allowed.
 * A line can be exempted with the comment `secret-scan: allow` if it is a
 * deliberate, non-secret example (keep these rare).
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const staged = process.argv.includes('--staged')

const files = execFileSync(
  'git',
  staged ? ['diff', '--cached', '--name-only', '--diff-filter=ACM'] : ['ls-files'],
  { encoding: 'utf8' },
)
  .split('\n')
  .filter(Boolean)
  .filter(f => !/(^|\/)pnpm-lock\.yaml$|\.(png|jpe?g|gif|webp|ico|woff2?|ttf|pdf|zip)$/i.test(f))

const PLACEHOLDER = /<[^>]+>|PASSWORD|xxxx|your[-_]|example|placeholder|changeme|REDACTED|\$\{|process\.env/i

const RULES = [
  { name: 'Postgres URL with a password', re: /postgres(?:ql)?:\/\/[^:@\s/]+:([^@\s/<]{6,})@/g },
  { name: 'Neon password (npg_…)', re: /\bnpg_[A-Za-z0-9]{8,}\b/g },
  { name: 'Private key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |)PRIVATE KEY-----/g },
  { name: 'Google OAuth client secret', re: /\bGOCSPX-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { name: 'Vercel/other bearer token assignment', re: /\b(?:VERCEL|NEON|UPSTOX)_[A-Z_]*TOKEN\s*[=:]\s*['"]?[A-Za-z0-9_-]{20,}/g },
  {
    name: 'Secret-looking assignment',
    re: /\b[A-Z][A-Z0-9_]*(?:SECRET|_KEY|PASSWORD|PASSWD|DATABASE_URL)\s*[=:]\s*['"]?([A-Za-z0-9+/_=.-]{20,})/g,
  },
]

const findings = []
for (const file of files) {
  let text
  try {
    text = staged
      ? execFileSync('git', ['show', `:${file}`], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
      : readFileSync(file, 'utf8')
  } catch {
    continue
  }
  if (text.includes('\u0000')) continue
  const lines = text.split('\n')
  lines.forEach((line, i) => {
    if (/secret-scan:\s*allow/.test(line)) return
    for (const rule of RULES) {
      rule.re.lastIndex = 0
      let m
      while ((m = rule.re.exec(line))) {
        const hit = m[1] ?? m[0]
        if (PLACEHOLDER.test(hit)) continue
        // Storage-key constants like FOO_KEY = 'ft_foo_cache_v1' are not secrets.
        if (rule.name === 'Secret-looking assignment' && /^[a-z0-9_.:-]+$/.test(hit) && /[_.:-]/.test(hit)) continue
        findings.push({ file, line: i + 1, rule: rule.name, preview: line.trim().replace(hit, hit.slice(0, 4) + '…').slice(0, 120) })
      }
    }
  })
}

if (findings.length) {
  console.error(`✗ ${findings.length} possible secret(s) found — remove them and rotate anything real:\n`)
  for (const f of findings) console.error(`  ${f.file}:${f.line}  [${f.rule}]  ${f.preview}`)
  console.error('\nSecrets belong in Vercel environment variables, never in the repository.')
  process.exit(1)
}
console.log(`✓ No secrets found in ${files.length} ${staged ? 'staged' : 'tracked'} files.`)
