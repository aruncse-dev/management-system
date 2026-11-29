/**
 * Quick-add helpers that learn from what was already entered: the frequent
 * "description · category · account" combinations, the account last used for
 * a category, and word completion for category / account names.
 *
 * All of it is computed on the device from rows the app has already loaded
 * (this cycle, plus the previous cycle's device copy) — no request, no table.
 * The per-category account memory is kept in the org-scoped device store so it
 * survives a new cycle with no rows yet.
 */
import { isoDate } from '../utils'
import type { Transaction } from '../types'
import { readSnapshot, writeSnapshot } from './snapshotCache'

export type QuickCombo = {
  desc: string
  category: string
  mode: string
  type: 'Expense' | 'Income'
  /** How many rows had it (for the label / tests). */
  count: number
}

const DAY_MS = 86_400_000
/** A row a week old counts half as much as one from today. */
const HALF_LIFE_DAYS = 7

function ageDays(row: Transaction, now: Date): number {
  const iso = isoDate(row.date)
  if (!iso) return 60
  const t = new Date(iso + 'T00:00:00').getTime()
  return Number.isFinite(t) ? Math.max(0, (now.getTime() - t) / DAY_MS) : 60
}

/**
 * The most-used combinations, recency-weighted, best first.
 *
 * Transfers and linked rows are left out: a transfer needs a destination and a
 * linked row a link, neither of which a chip can fill. Two rows are the same
 * combination when description (case-insensitively), category and account
 * match; the most recent spelling of the description is the one offered.
 */
export function frequentCombos(rows: readonly Transaction[], now = new Date(), limit = 6): QuickCombo[] {
  const byKey = new Map<string, QuickCombo & { score: number; newest: number }>()
  for (const r of rows) {
    if (r.t !== 'Expense' && r.t !== 'Income') continue
    if (r.refKind || r.refId) continue
    const category = (r.c ?? '').trim()
    const mode = (r.m ?? '').trim()
    if (!category || !mode || !(r.a > 0)) continue
    const desc = (r.desc ?? '').trim() || category
    const key = `${desc.toLowerCase()}\u0000${category}\u0000${mode}\u0000${r.t}`
    const age = ageDays(r, now)
    const weight = Math.pow(0.5, age / HALF_LIFE_DAYS)
    const cur = byKey.get(key)
    if (cur) {
      cur.count += 1
      cur.score += weight
      if (age < cur.newest) {
        cur.newest = age
        cur.desc = desc
      }
    } else {
      byKey.set(key, { desc, category, mode, type: r.t, count: 1, score: weight, newest: age })
    }
  }
  return [...byKey.values()]
    .sort((a, b) => b.score - a.score || b.count - a.count || a.newest - b.newest)
    .slice(0, limit)
    .map(({ desc, category, mode, type, count }) => ({ desc, category, mode, type, count }))
}

/** The line a chip types for you: everything but the amount. */
export function comboLine(c: QuickCombo): string {
  const parts = [c.type === 'Income' ? 'got' : '', c.desc.toLowerCase() === c.category.toLowerCase() ? '' : c.desc, c.category, c.mode]
  return parts.filter(Boolean).join(' ')
}

// ---------------------------------------------------------------------------
// Last-used account per category (D2)
// ---------------------------------------------------------------------------

type ModeMemory = { byCategory: Record<string, string>; last: string; lastCategory: string }
const MEMORY_SNAP = 'quickadd:modes'

function emptyMemory(): ModeMemory {
  return { byCategory: {}, last: '', lastCategory: '' }
}

export function readModeMemory(): ModeMemory {
  const m = readSnapshot<ModeMemory>(MEMORY_SNAP)
  if (!m || typeof m !== 'object' || typeof m.byCategory !== 'object') return emptyMemory()
  return { byCategory: { ...m.byCategory }, last: String(m.last ?? ''), lastCategory: String(m.lastCategory ?? '') }
}

/** Remember the account used for a category (and overall). Call after a successful save. */
export function rememberMode(category: string, mode: string): void {
  if (!mode.trim()) return
  const m = readModeMemory()
  if (category.trim() && category !== 'Transfer') {
    m.byCategory[category] = mode
    m.lastCategory = category
  }
  m.last = mode
  writeSnapshot(MEMORY_SNAP, m)
}

/**
 * The account to suggest for `category`, in order: the one last used with that
 * category (device memory, then the loaded rows), the one last used at all,
 * then the first payment source. Only ever a source that still exists.
 */
export function suggestModeFor(
  category: string,
  rows: readonly Transaction[],
  modes: readonly string[],
  memory: ModeMemory = readModeMemory(),
): string {
  const live = new Set(modes)
  const fromMemory = category ? memory.byCategory[category] : ''
  if (fromMemory && live.has(fromMemory)) return fromMemory
  // Rows are newest first; the first match is the most recent use.
  if (category) {
    const hit = rows.find(r => r.c === category && r.t !== 'Transfer' && live.has(r.m))
    if (hit) return hit.m
  }
  if (memory.last && live.has(memory.last)) return memory.last
  const recent = rows.find(r => live.has(r.m))
  if (recent) return recent.m
  return modes[0] ?? ''
}

/** Category the full form starts with: the last one used, if it still exists. */
export function lastCategory(rows: readonly Transaction[], categories: readonly string[], memory = readModeMemory()): string {
  const live = new Set(categories)
  if (memory.lastCategory && live.has(memory.lastCategory)) return memory.lastCategory
  const hit = rows.find(r => r.t === 'Expense' && live.has(r.c))
  return hit?.c ?? ''
}

// ---------------------------------------------------------------------------
// Word completion (D1)
// ---------------------------------------------------------------------------

export type WordSuggestion = { label: string; kind: 'category' | 'account'; line: string }

/**
 * Names the last word(s) typed could be the start of. Offered, never applied:
 * the line only changes when a suggestion is tapped. The parser itself only
 * takes an exact or unambiguous match, so "veg" with two "Veg…" categories
 * stays blank until you pick one here.
 */
export function completeWords(
  text: string,
  lists: { categories: readonly string[]; modes: readonly string[] },
  limit = 3,
): WordSuggestion[] {
  if (!text || /\s$/.test(text)) return []
  const words = text.trim().split(/\s+/)
  // The amount alone is not a word worth completing.
  if (words.length < 2) return []
  const out: WordSuggestion[] = []
  const seen = new Set<string>()
  for (let n = Math.min(3, words.length - 1); n >= 1; n--) {
    const tail = words.slice(words.length - n).join(' ').toLowerCase()
    if (tail.length < 2) continue
    const head = words.slice(0, words.length - n).join(' ')
    const add = (label: string, kind: WordSuggestion['kind']) => {
      const k = `${kind}:${label}`
      if (seen.has(k) || out.length >= limit) return
      seen.add(k)
      out.push({ label, kind, line: `${head} ${label} ` })
    }
    for (const c of lists.categories) {
      const l = c.toLowerCase()
      if (l !== tail && l.startsWith(tail)) add(c, 'category')
    }
    for (const m of lists.modes) {
      const l = m.toLowerCase()
      if (l !== tail && l.startsWith(tail)) add(m, 'account')
    }
    if (out.length) break
  }
  return out
}
