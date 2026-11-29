/**
 * Turning the server's `exportData` payload into files on the device.
 *
 * The server only returns data (org-scoped); the files are built here so
 * nothing is written anywhere but the user's own downloads.
 */

/** One stored transaction row, as `exportData` returns it (DB column names). */
export type ExportTxnRow = {
  id: string
  date: string
  description: string
  amount: string | number
  category: string | null
  type: string
  mode: string | null
  transferTo: string | null
  notes: string | null
  monthYear: string
  refKind: string | null
  refId: string | null
}

const CSV_COLUMNS: { head: string; get: (r: ExportTxnRow) => string | number | null }[] = [
  { head: 'date', get: r => r.date },
  { head: 'description', get: r => r.description },
  { head: 'amount', get: r => Number(r.amount) },
  { head: 'type', get: r => r.type },
  { head: 'category', get: r => r.category },
  { head: 'mode', get: r => r.mode },
  { head: 'transfer_to', get: r => r.transferTo },
  { head: 'notes', get: r => r.notes },
  { head: 'cycle', get: r => r.monthYear },
  { head: 'linked_kind', get: r => r.refKind },
  { head: 'linked_id', get: r => r.refId },
  { head: 'id', get: r => r.id },
]

/**
 * One CSV cell. Text that a spreadsheet would run as a formula (`=`, `+`, `-`,
 * `@`, tab, CR) gets a leading apostrophe; numbers are written as numbers.
 */
export function csvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : ''
  let s = String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/**
 * Transactions as CSV, oldest first. Starts with a byte-order mark so Excel
 * reads it as UTF-8 (₹, names in other scripts) instead of mangling it.
 */
export function transactionsCsv(rows: readonly ExportTxnRow[]): string {
  const lines = [CSV_COLUMNS.map(c => c.head).join(',')]
  for (const r of rows) lines.push(CSV_COLUMNS.map(c => csvCell(c.get(r))).join(','))
  return '﻿' + lines.join('\r\n') + '\r\n'
}

/** Save `content` as a file in the browser's downloads. Returns the object URL (revoke when done). */
export function downloadFile(filename: string, content: string, mime: string): string {
  const url = URL.createObjectURL(new Blob([content], { type: mime }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  return url
}
