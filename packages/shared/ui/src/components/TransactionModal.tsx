import { useEffect, useId, useRef, useState } from 'react'
import { X } from 'lucide-react'
import type { Transaction, TransactionForm } from '@fintracker-vault/types'
import { CATEGORIES, INCOME_CATS } from '@fintracker-vault/config'
import { OptionCombobox } from './OptionCombobox'
import { RefCombobox } from './RefCombobox'
import { SheetBackdrop } from './sheetHistory'

const ALL_CATS = [...CATEGORIES, ...INCOME_CATS]

/**
 * A module row a transaction can be linked to.
 *
 * Selecting one stores `ref_kind`/`ref_id` on the transaction and the server
 * mirrors the entry into that module's own ledger, so a loan repayment is typed
 * once instead of twice. The reference is soft: if the target is later deleted
 * the transaction survives with a link that no longer resolves.
 */
export type TransactionRefOption = {
  /** Stored in `ref_kind` — e.g. `emi_loan`, `jewel_loan`, `cash_loan`. */
  kind: string
  /** Stored in `ref_id` — the target row's own id. */
  id: string
  label: string
  /** Heading this option is grouped under in the dropdown. */
  group: string
  /** Transaction types this target accepts. Omitted means any type. */
  types?: readonly string[]
  /** Pre-fills the amount when it is still empty (fixed EMIs). */
  amount?: number
}

/**
 * A module that accepts a link to something not yet in it — today only a
 * lending book, where the "row" is just a person's name. Typing a name that is
 * not listed offers `+ Add "<name>" as a new person`; picking it links the
 * transaction and the server mirror creates that person's first entry.
 */
export type TransactionRefNewOption = {
  kind: string
  group: string
  types?: readonly string[]
  /** Builds the stored `ref_id` from the typed name. */
  idFor: (name: string) => string
}

export type TransactionModalApi = {
  addRow: (p: Record<string, unknown>) => Promise<unknown>
  updateRow: (p: Record<string, unknown>) => Promise<unknown>
  deleteRow: (month: string, year: string, id: string) => Promise<unknown>
}

interface Props {
  row: Transaction | null
  month: string
  year: string
  onClose: () => void
  /**
   * `saved.date` is the row's date as `DD-MMM-YY`, with the category and
   * account it was saved with; `saved` is absent after a delete.
   */
  onSaved: (saved?: { date: string; c: string; m: string }) => void
  showStatus: (msg: string) => void
  api: TransactionModalApi
  /** Accounts + credit sources allowed as transaction `mode` (payment source). */
  paymentModeOptions: readonly string[]
  /** Accounts + credits allowed as transfer destination (same as payment sources for symmetry). */
  transferTargetOptions: readonly string[]
  /** Expense categories (e.g. `CATEGORIES` ∪ budget names). Defaults to `CATEGORIES` from config. */
  expenseCategoryOptions?: readonly string[]
  /** Income categories (e.g. `ALL_CATS` ∪ budget names). Defaults to merged config lists. */
  incomeCategoryOptions?: readonly string[]
  /** Amount field label (include currency when helpful). */
  amountLabel?: string
  /** Amount input placeholder (e.g. formatted zero in display currency). */
  amountPlaceholder?: string
  /** Module rows this transaction can be linked to. Empty hides the field entirely. */
  refOptions?: readonly TransactionRefOption[]
  /** Modules that accept a new name from the link field (e.g. lending books). */
  refNewOptions?: readonly TransactionRefNewOption[]
  /**
   * Id for a new row, made by the caller (a UUID). Sent with every Add from
   * this form, so tapping Add again after a timeout is the same row on the
   * server rather than a second copy. Ignored when editing.
   */
  newRowId?: string
  /**
   * Category a new row starts with — the last one used, say. Blank by default:
   * a hard-coded guess ("Groceries") was saved unnoticed under every org,
   * including ones with no such category.
   */
  defaultCategory?: string
  /**
   * Account to suggest for a category (the one last used with it). Applied to
   * a new row whenever the category changes, until the account is picked by
   * hand.
   */
  suggestMode?: (category: string) => string | undefined
  /**
   * Reads the typed amount. The default accepts plain and correctly grouped
   * numbers ("1200", "1,200", "1,20,000"); a host can pass one that also takes
   * shorthand ("1.5k").
   */
  parseAmount?: (typed: string) => number | null
}

const AMOUNT_PLAIN = /^(?:\d+(?:\.\d+)?|\.\d+)$/
const AMOUNT_GROUPED = /^(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/

/** Plain or correctly grouped positive number, else null. `parseFloat("1,200")` is 1. */
function defaultParseAmount(typed: string): number | null {
  const t = typed.trim()
  if (!AMOUNT_PLAIN.test(t) && !AMOUNT_GROUPED.test(t)) return null
  const n = Number(t.replace(/,/g, ''))
  return Number.isFinite(n) && n > 0 ? n : null
}

const TYPES = ['Expense', 'Income', 'Transfer'] as const

/** Local-time today. `toISOString()` is UTC and reads as yesterday until 05:30 IST. */
function todayISO() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function gasDate(iso: string) {
  if (!iso) return ''
  const [y, m, d] = iso.split('-')
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${d}-${months[parseInt(m, 10) - 1]}-${y.slice(2)}`
}

function isoFromGas(s: string) {
  if (!s) return todayISO()
  const months: Record<string, string> = {
    Jan: '01',
    Feb: '02',
    Mar: '03',
    Apr: '04',
    May: '05',
    Jun: '06',
    Jul: '07',
    Aug: '08',
    Sep: '09',
    Oct: '10',
    Nov: '11',
    Dec: '12',
  }
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2})$/)
  if (!m) return todayISO()
  return `20${m[3]}-${months[m[2]]}-${m[1].padStart(2, '0')}`
}


function buildTransactionFormFromRow(
  row: Transaction | null,
  paymentModeOptions: readonly string[],
  transferTargetOptions: readonly string[],
  defaultCategory = '',
  suggestMode?: (category: string) => string | undefined,
): TransactionForm {
  const defaultMode = paymentModeOptions[0] ?? 'Cash'
  const defaultTo = transferTargetOptions[0] ?? paymentModeOptions[0] ?? 'Cash'
  if (!row) {
    const suggested = defaultCategory ? suggestMode?.(defaultCategory) : undefined
    return {
      date: todayISO(),
      desc: '',
      a: '',
      c: defaultCategory,
      t: 'Expense',
      m: suggested && paymentModeOptions.includes(suggested) ? suggested : defaultMode,
      notes: '',
      toAcct: defaultTo,
      ref: '',
    }
  }
  let notes = row.notes || ''
  let toAcct = defaultTo
  if (row.t === 'Transfer') {
    const col = (row.transferTo ?? '').trim()
    if (col) {
      toAcct = col
      notes = (row.notes ?? '').trim()
    } else {
      const trimmed = notes.trim()
      const m = trimmed.match(/^(?:→|->)\s*(.+?)(?:\s*·\s*([\s\S]*))?$/)
      if (m) {
        toAcct = m[1].trim() || defaultTo
        notes = (m[2] || '').trim()
      }
    }
  }
  return {
    date: isoFromGas(row.date),
    desc: row.desc || '',
    a: String(row.a),
    c: row.c || '',
    t: row.t || 'Expense',
    // A prefilled new row (a duplicate, a reminder) may carry no account yet.
    m: row.m || (row.c && suggestMode?.(row.c)) || defaultMode,
    notes,
    toAcct,
    ref: row.refKind && row.refId ? `${row.refKind}:${row.refId}` : '',
  }
}

export default function TransactionModal({
  row,
  month,
  year,
  onClose,
  onSaved,
  showStatus,
  api,
  paymentModeOptions,
  transferTargetOptions,
  expenseCategoryOptions,
  incomeCategoryOptions,
  amountLabel = 'Amount',
  amountPlaceholder = '0',
  refOptions = [],
  refNewOptions = [],
  newRowId,
  defaultCategory = '',
  suggestMode,
  parseAmount = defaultParseAmount,
}: Props) {
  const isEdit = Boolean(row?.id)
  const uid = useId()
  const fid = (k: string) => `${uid}-${k}`
  const amountRef = useRef<HTMLInputElement>(null)
  const defaultTo = transferTargetOptions[0] ?? paymentModeOptions[0] ?? 'Cash'
  const [form, setForm] = useState<TransactionForm>(() =>
    buildTransactionFormFromRow(row, paymentModeOptions, transferTargetOptions, defaultCategory, suggestMode),
  )
  /**
   * Unsaved edits: anything changed since open, or a new entry that arrived
   * prefilled (a quick-add line handed to the form). A backdrop tap or Back
   * then asks before throwing it away.
   */
  const initialForm = useRef(form)
  const dirty = JSON.stringify(form) !== JSON.stringify(initialForm.current) || (!isEdit && Boolean(String(initialForm.current.a ?? '').trim()))
  /** The account was picked by hand: stop following the category's last-used one. */
  const modeTouched = useRef(isEdit)

  // The amount is the one field every entry needs and the first one typed.
  // Not on edit: opening a row to read it should not pop the keyboard.
  useEffect(() => {
    if (isEdit) return
    const t = setTimeout(() => amountRef.current?.focus(), 30)
    return () => clearTimeout(t)
  }, [isEdit])
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [delConfirm, setDelConfirm] = useState(false)
  /** Links made to a name typed in the link field (not in `refOptions` yet). */
  const [createdRefs, setCreatedRefs] = useState<TransactionRefOption[]>([])
  const allRefOptions = createdRefs.length ? [...refOptions, ...createdRefs] : refOptions

  const isTransfer = form.t === 'Transfer'
  // A target only offers itself for the types it can represent — a loan
  // repayment is an expense, so the field disappears on Income entirely.
  const linkable = allRefOptions.filter(o => !o.types || o.types.includes(form.t))
  const linkableNew = refNewOptions.filter(o => !o.types || o.types.includes(form.t))
  const selectedRef = linkable.find(o => `${o.kind}:${o.id}` === form.ref) ?? null
  // An edit whose target no longer resolves keeps its ref rather than silently
  // dropping it — clearing the field would quietly unlink the module row.
  const staleRef = form.ref && !selectedRef ? form.ref : ''
  const cats: readonly string[] =
    form.t === 'Income'
      ? (incomeCategoryOptions ?? ALL_CATS)
      : (expenseCategoryOptions ?? CATEGORIES)

  function set(k: keyof TransactionForm, v: string) {
    setForm(f => ({ ...f, [k]: v }))
  }

  function setCategory(v: string) {
    setForm(f => {
      if (modeTouched.current) return { ...f, c: v }
      const m = suggestMode?.(v)
      return { ...f, c: v, m: m && paymentModeOptions.includes(m) ? m : f.m }
    })
  }

  function setMode(v: string) {
    modeTouched.current = true
    set('m', v)
  }

  /**
   * Picking a link fills the amount and description when they are still blank.
   * EMIs have no part payment, so their amount is known the moment the loan is
   * chosen; anything already typed is left alone.
   */
  function setRef(v: string, created?: TransactionRefOption) {
    if (created) setCreatedRefs(c => [...c.filter(o => o.kind !== created.kind || o.id !== created.id), created])
    const opt = created ?? allRefOptions.find(o => `${o.kind}:${o.id}` === v)
    setForm(f => ({
      ...f,
      ref: v,
      a: !f.a && opt?.amount ? String(opt.amount) : f.a,
      desc: !f.desc.trim() && opt ? opt.label : f.desc,
    }))
  }

  /**
   * Changing the type can invalidate the link (an expense-only loan on an
   * Income row), so drop it rather than saving a mirror that can never exist.
   */
  function setType(v: string) {
    setForm(f => {
      const opt = allRefOptions.find(o => `${o.kind}:${o.id}` === f.ref)
      const keep = !opt || !opt.types || opt.types.includes(v)
      return { ...f, t: v, ref: keep ? f.ref : '' }
    })
  }

  async function save() {
    const amount = parseAmount(form.a)
    if (amount === null) {
      showStatus(form.a.trim() ? '⚠ Amount must be a number greater than 0' : '⚠ Enter an amount')
      amountRef.current?.focus()
      return
    }
    if (!isTransfer && !form.c.trim()) {
      showStatus('⚠ Pick a category')
      return
    }
    setSaving(true)
    const extra = form.notes.trim()
    const notes = isTransfer ? extra : form.notes
    const transferTo = isTransfer ? (form.toAcct || '').trim() : ''
    const [refKind, refId] = (form.ref || '').split(':')
    // Optional, like quick add: a blank description is the category, which is
    // what "500 Vegetables Cash" saves too.
    const desc = form.desc.trim() || (isTransfer ? 'Transfer' : form.c.trim())
    const p = {
      month,
      year,
      date: gasDate(form.date),
      desc,
      a: amount,
      c: isTransfer ? 'Transfer' : form.c,
      t: form.t,
      m: form.m,
      notes,
      ...(isTransfer ? { transferTo } : {}),
      // Always sent, so clearing the dropdown actually unlinks on save.
      refKind: refKind && refId ? refKind : '',
      refId: refKind && refId ? refId : '',
    }
    try {
      if (isEdit && row?.id) await api.updateRow({ ...p, id: row.id })
      else await api.addRow(newRowId ? { ...p, id: newRowId } : p)
      onSaved({ date: p.date, c: p.c, m: p.m })
    } catch (e) {
      showStatus('⚠ ' + (e instanceof Error ? e.message : 'Save failed'))
    } finally {
      setSaving(false)
    }
  }

  async function del() {
    if (!delConfirm) {
      setDelConfirm(true)
      return
    }
    if (!row) return
    setDeleting(true)
    try {
      await api.deleteRow(month, year, row.id)
      onSaved()
    } catch (e) {
      showStatus('⚠ ' + (e instanceof Error ? e.message : 'Delete failed'))
      setDeleting(false)
    }
  }

  return (
    <SheetBackdrop onClose={onClose} dirty={dirty}>
      <div
        className="modal"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="modal-hd modal-hd--blue">
          <span className="modal-title">{isEdit ? 'Edit Transaction' : 'Add Transaction'}</span>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="modal-body transaction-modal-body">
          <div className="form-row">
            <label className="form-lbl" htmlFor={fid('a')}>{amountLabel}</label>
            <input
              ref={amountRef}
              id={fid('a')}
              className="form-inp"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              enterKeyHint="next"
              placeholder={amountPlaceholder}
              value={form.a}
              onChange={e => set('a', e.target.value)}
            />
          </div>
          <div className="form-row">
            <span className="form-lbl" id={fid('t')}>Type</span>
            {/* One tap, all three visible — the <select> it replaced opened the
                system picker to choose between three words. */}
            <div className="ui-kit-seg" role="radiogroup" aria-labelledby={fid('t')}>
              {TYPES.map(t => (
                <button
                  key={t}
                  type="button"
                  role="radio"
                  aria-checked={form.t === t}
                  className={`ui-kit-seg-btn${form.t === t ? ' active' : ''}`}
                  data-type={t}
                  onClick={() => setType(t)}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>
          {!isTransfer && (
            <div className="form-row">
              <label className="form-lbl">Category</label>
              <OptionCombobox value={form.c} options={cats} onChange={setCategory} />
            </div>
          )}
          <div className="form-row">
            <label className="form-lbl" htmlFor={fid('d')}>Description</label>
            <input
              id={fid('d')}
              className="form-inp"
              type="text"
              placeholder={isTransfer ? 'Optional' : form.c ? `Optional — "${form.c}" if blank` : 'Optional'}
              value={form.desc}
              onChange={e => set('desc', e.target.value)}
            />
          </div>
          <div className="form-row">
            <label className="form-lbl">{isTransfer ? 'From account' : 'Mode / Account'}</label>
            {/* A combobox, like category and link above it. The account list is
                the longest closed list in this form, and the one most worth
                typing two letters at rather than scrolling. An account the list
                no longer offers is preserved by the combobox itself, so the
                explicit "(legacy)" option this replaced is no longer needed. */}
            <OptionCombobox
              value={form.m}
              options={paymentModeOptions}
              onChange={setMode}
              ariaLabel="Mode / Account"
              placeholder="Tap to search accounts"
              order="given"
            />
          </div>
          {isTransfer && (
            <div className="form-row">
              <label className="form-lbl">Transfer To</label>
              <OptionCombobox
                /* `toAcct` is optional on the form type; the <select> this
                   replaced fell back to its first option when unset, and the
                   default target is that same first option. */
                value={form.toAcct ?? defaultTo}
                options={transferTargetOptions}
                onChange={v => set('toAcct', v)}
                ariaLabel="Transfer To"
                placeholder="Tap to search accounts"
                order="given"
              />
            </div>
          )}
          {(linkable.length > 0 || linkableNew.length > 0) && (
            <div className="form-row">
              <label className="form-lbl">Link to</label>
              <RefCombobox
                value={form.ref ?? ''}
                options={linkable}
                onChange={setRef}
                staleRef={staleRef}
                newOptions={linkableNew}
              />
            </div>
          )}
          <div className="form-row">
            <label className="form-lbl" htmlFor={fid('dt')}>Date</label>
            <input id={fid('dt')} className="form-inp" type="date" value={form.date} onChange={e => set('date', e.target.value)} />
          </div>
          <div className="form-row">
            <label className="form-lbl" htmlFor={fid('n')}>{isTransfer ? 'Memo (optional)' : 'Notes'}</label>
            <input
              id={fid('n')}
              className="form-inp"
              type="text"
              placeholder={isTransfer ? 'Shown after · in stored notes' : 'Optional notes'}
              value={form.notes}
              onChange={e => set('notes', e.target.value)}
            />
          </div>
        </div>
        <div className="modal-foot">
          <div className="modal-foot-l">
            {isEdit && (
              <button type="button" className="ui-kit-btn ui-kit-btn--solid btn-red" onClick={del} disabled={deleting}>
                {deleting ? 'Deleting…' : delConfirm ? 'Confirm delete?' : 'Delete'}
              </button>
            )}
          </div>
          <button type="button" className="ui-kit-btn ui-kit-btn--soft ui-kit-btn--cancel" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="ui-kit-btn ui-kit-btn--solid" onClick={save} disabled={saving}>
            {saving ? 'Saving…' : isEdit ? 'Save' : 'Add'}
          </button>
        </div>
      </div>
    </SheetBackdrop>
  )
}
