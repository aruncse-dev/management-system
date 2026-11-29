import { useEffect, useRef, useState } from 'react'
import { Download, Loader2 } from 'lucide-react'
import { localIsoDate } from '@fintracker-vault/utils'
import { api } from '../api'
import { downloadFile, transactionsCsv } from '../lib/exportData'
import { SectionBlock } from '../ui'

type Saved = { jsonName: string; jsonUrl: string; csvName: string; csvUrl: string; summary: string }

/**
 * Settings → Export data.
 *
 * One tap downloads two files: a JSON copy of everything FinTracker holds for
 * the active org (all months, budgets, accounts, lending, loans and their
 * repayments, savings, gold, subscriptions, investments, settings) and a CSV
 * of the transactions for a spreadsheet. Links stay on screen afterwards in
 * case the browser blocked the second download.
 */
export function ExportDataCard() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState<Saved | null>(null)
  const urls = useRef<string[]>([])

  useEffect(() => () => urls.current.forEach(u => URL.revokeObjectURL(u)), [])

  async function run() {
    setBusy(true)
    setError('')
    try {
      const data = await api.exportData()
      const day = localIsoDate()
      const slug = (data.org?.name || 'org').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'org'
      const jsonName = `fintracker-${slug}-${day}.json`
      const csvName = `fintracker-${slug}-transactions-${day}.csv`
      urls.current.forEach(u => URL.revokeObjectURL(u))
      const jsonUrl = downloadFile(jsonName, JSON.stringify(data, null, 2), 'application/json')
      // A beat apart: some browsers drop a second download fired in the same tick.
      await new Promise(r => setTimeout(r, 400))
      const csvUrl = downloadFile(csvName, transactionsCsv(data.transactions ?? []), 'text/csv;charset=utf-8')
      urls.current = [jsonUrl, csvUrl]
      const c = data.counts ?? {}
      setSaved({
        jsonName,
        jsonUrl,
        csvName,
        csvUrl,
        summary: `${c.transactions ?? 0} transactions, ${c.loans ?? 0} loans, ${c.lending ?? 0} lending entries, ${c.savings ?? 0} savings entries, ${c.subscriptions ?? 0} subscriptions`,
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <SectionBlock title="Export data" icon={<Download size={14} aria-hidden />}>
      <div className="txn-cards">
        {/* Same card as the other General sections. */}
        <div className="ui-kit-holding-card ui-kit-holding-card--accent-navy txn-entry-card" role="group">
          <p style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--muted)' }}>
            Download a copy of everything in FinTracker for this organization: a JSON file with all data and a CSV of
            all transactions.
          </p>
          <button
            type="button"
            className="ui-kit-btn ui-kit-btn--solid ui-kit-btn-inline settings-action-btn"
            onClick={() => void run()}
            disabled={busy}
            data-testid="export-data"
          >
            {busy ? <Loader2 size={14} className="spin-icon" /> : <Download size={14} aria-hidden />}
            {busy ? 'Preparing…' : 'Export data'}
          </button>
          {error ? (
            <div className="settings-alert" role="alert" style={{ marginTop: 10 }}>
              {error}
            </div>
          ) : null}
          {saved ? (
            <div style={{ marginTop: 10, fontSize: 13 }} role="status">
              <div>Exported {saved.summary}.</div>
              <div style={{ marginTop: 4 }}>
                Not downloaded?{' '}
                <a href={saved.jsonUrl} download={saved.jsonName}>
                  JSON
                </a>{' '}
                ·{' '}
                <a href={saved.csvUrl} download={saved.csvName}>
                  CSV
                </a>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </SectionBlock>
  )
}
