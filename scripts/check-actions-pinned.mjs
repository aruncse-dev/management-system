#!/usr/bin/env node
/**
 * Every `uses:` in .github/workflows must name a full 40-character commit SHA
 * (with a `# vX.Y.Z` comment). A tag like `@v4` can be moved by whoever
 * controls that action's repository; a SHA cannot.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = '.github/workflows'
const bad = []
for (const f of readdirSync(dir).filter(n => /\.ya?ml$/.test(n))) {
  readFileSync(join(dir, f), 'utf8').split('\n').forEach((line, i) => {
    const m = line.match(/^\s*-?\s*uses:\s*([^\s#]+)/)
    if (!m) return
    const ref = m[1]
    if (ref.startsWith('./') || ref.startsWith('docker://')) return
    if (!/@[0-9a-f]{40}$/.test(ref)) bad.push(`${join(dir, f)}:${i + 1}  ${ref}`)
  })
}
if (bad.length) {
  console.error('✗ Actions not pinned to a full commit SHA:\n  ' + bad.join('\n  '))
  process.exit(1)
}
console.log('✓ Every action is pinned to a commit SHA.')
