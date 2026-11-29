import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { X, Zap } from 'lucide-react'
import { localIsoDate, newClientId, parseQuickAdd, quickAddSummary } from '@fintracker-vault/utils'
import { api } from '../api'
import { gasDate } from '../utils'
import type { Transaction } from '../types'
import { comboLine, completeWords, type QuickCombo } from '../lib/quickSuggest'
import { useSheetHistory } from '@fintracker-vault/ui'

/**
 * One-line spend entry, docked at the bottom of every tab.
 *
 *     500 Vegetables Cash
 *     100 Auto Travel Cash
 *     100 Temple VIsit Travel HDFC Bank
 *
 * Floating rather than sitting on the register, because adding a spend is not
 * something you go to a screen to do — it happens while you are looking at the
 * dashboard, or at nothing. The plus button opens this instead of the form: the
 * overwhelming majority of entries are four fields in one line, and a modal for
 * that is a screen and a tap spent on nothing.
 *
 * Saves optimistically: Enter clears the box and the row shows in the list at
 * once, while the save runs behind it. Several entries can be in flight. One
 * that fails is kept by the parent (`onSubmit` rejects after storing it) with
 * Retry / Edit / Discard, so nothing is lost even if this box has been closed.
 * It is deliberately not put back into the box: a timed-out save may still
 * have landed, and Enter on the restored text would save it a second time
 * under a new id.
 *
 * The parsed split sits under the box, so what will be written
 * is visible before Enter, and the form is always one tap away for anything the
 * line cannot express — a transfer, a link, a note.
 */
export function QuickAddBar({
  month,
  year,
  categories,
  incomeCategories,
  modes,
  onSubmit,
  onExpand,
  onClose,
  initialText = '',
  combos = [],
  suggestMode,
}: {
  month: string
  year: string
  /** Live expense categories, budget names included. */
  categories: readonly string[]
  incomeCategories: readonly string[]
  /** Live payment sources. */
  modes: readonly string[]
  /**
   * Persist one entry. Called with the payload for `api.addRow` and the row as
   * it should appear in the list — both carry the same client-made `id` — and
   * resolves once the server has it. On failure the parent keeps the entry.
   */
  onSubmit: (payload: Record<string, unknown>, row: Transaction) => Promise<void>
  /** Hand off to the full form, prefilled with whatever parsed. */
  onExpand: (draft: Transaction) => void
  onClose: () => void
  /** Prefilled line, e.g. from a DayNest reminder link (`?quick=1&q=…`). Never saved without Enter. */
  initialText?: string
  /** Frequent entries, offered as one-tap chips while the box is empty. */
  combos?: readonly QuickCombo[]
  /**
   * The account to use when the line names none — the one last used for the
   * category, else the last used at all. Falls back to the first source.
   */
  suggestMode?: (category: string) => string
}) {
  const [text, setText] = useState(initialText)
  // Android Back works like Escape here: clears a typed line first, then closes
  // the bar — instead of leaving the page.
  const textRef = useRef(text)
  textRef.current = text
  useSheetHistory(true, () => {
    if (textRef.current) {
      setText('')
      return false
    }
    onClose()
  })
  /**
   * After a chip: the line is filled and the caret waits in front of it for
   * the amount, with the number keyboard up. Back to text on save, Escape or
   * leaving the box.
   */
  const [amountFirst, setAmountFirst] = useState(false)
  /** Caret to place after the next render (chips and completions move it). */
  const caretRef = useRef<number | null>(null)
  /** Entries sent but not yet confirmed — typing the next one never waits on them. */
  const [pending, setPending] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useLayoutEffect(() => {
    const at = caretRef.current
    if (at === null) return
    caretRef.current = null
    const el = inputRef.current
    if (!el) return
    el.focus()
    try {
      el.setSelectionRange(at, at)
    } catch {
      /* not a text input */
    }
  })

  function pickCombo(c: QuickCombo) {
    // Blur first so the keyboard comes back as the number pad when the box is
    // focused again with inputMode="decimal" (Android only switches on focus).
    inputRef.current?.blur()
    // A leading space so the amount typed at the caret stays its own word.
    setText(` ${comboLine(c)}`)
    setAmountFirst(true)
    caretRef.current = 0
  }

  const lists = useMemo(() => {
    // `incomeCategories` is everything an Income row may be filed under, which
    // includes every expense category too. Only the names that are income and
    // nothing else may flip the row — otherwise "500 Vegetables Cash" saves as
    // Income, as it did. Expense is the default; "Salary" is what changes it.
    const expense = new Set(categories.map(c => c.trim().toLowerCase()))
    return {
      categories: [...new Set([...categories, ...incomeCategories])],
      modes,
      incomeCategories: incomeCategories.filter(c => !expense.has(c.trim().toLowerCase())),
    }
  }, [categories, incomeCategories, modes])

  const parsed = useMemo(
    () => (text.trim() ? parseQuickAdd(text, lists) : null),
    [text, lists],
  )

  /**
   * What is still missing, named. An amount and a category are the two the
   * register cannot do without — a blank category makes the row invisible to
   * every budget and breakdown on the dashboard, which is worse than never
   * having saved it.
   */
  const missing = !parsed
    ? []
    : [!parsed.amount ? 'an amount' : null, !parsed.category ? 'a category' : null].filter(Boolean)

  const ready = Boolean(parsed?.matched) && missing.length === 0

  /** The account a save will use: typed, else the remembered one for the category. */
  const mode = parsed?.mode ?? suggestMode?.(parsed?.category ?? '') ?? modes[0] ?? ''

  const completions = useMemo(
    () => (amountFirst ? [] : completeWords(text, { categories: lists.categories, modes })),
    [amountFirst, text, lists.categories, modes],
  )

  function draft(): Transaction {
    return {
      id: '',
      date: gasDate(parsed?.date ?? todayIso()),
      desc: parsed?.desc ?? '',
      a: Number(parsed?.amount ?? 0),
      c: parsed?.category ?? '',
      t: parsed?.type ?? 'Expense',
      m: mode,
      notes: '',
    }
  }

  function save() {
    if (!parsed || !ready) return
    const date = gasDate(parsed.date ?? todayIso())
    // Named here, on the device: the optimistic row, the save and any retry
    // all refer to this one id, and the server stores it as is.
    const id = newClientId()
    const payload = {
      id,
      month,
      year,
      date,
      desc: (parsed.desc ?? parsed.category ?? '').trim(),
      a: Number(parsed.amount),
      c: parsed.category,
      t: parsed.type,
      // Not typed: the account last used for this category (D2), else the
      // last used at all, else the first configured source.
      m: mode,
      notes: '',
    }
    const row: Transaction = {
      id,
      date,
      desc: payload.desc,
      a: payload.a,
      c: String(payload.c ?? ''),
      t: (payload.t ?? 'Expense') as Transaction['t'],
      m: payload.m,
      notes: '',
    }
    // Cleared and left open at once: catching up on a few days is type, Enter,
    // type, Enter — waiting on the network between each was the whole cost.
    setText('')
    setAmountFirst(false)
    inputRef.current?.focus()
    setPending(n => n + 1)
    void onSubmit(payload, row)
      // The parent has kept the entry and said so; it can do that even when
      // this box is already closed, which a message from here could not.
      .catch(() => {})
      .finally(() => setPending(n => n - 1))
  }

  return (
    <div className="quickadd" role="dialog" aria-label="Quick add a transaction">
      <div className="quickadd-field">
        <Zap size={15} className="quickadd-icon" />
        <input
          ref={inputRef}
          className="form-inp"
          type="text"
          inputMode={amountFirst ? 'decimal' : 'text'}
          enterKeyHint="done"
          autoComplete="off"
          aria-label="Quick add a transaction"
          placeholder="500 Vegetables Cash"
          value={text}
          onChange={e => {
            const v = e.target.value
            setText(v)
            if (amountFirst && !v.trim()) setAmountFirst(false)
          }}
          onBlur={() => setAmountFirst(false)}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault()
              if (ready) save()
              else onExpand(draft())
            } else if (e.key === 'Escape') {
              e.preventDefault()
              setAmountFirst(false)
              if (text) setText('')
              else onClose()
            }
          }}
        />
        <button type="button" className="quickadd-close" onClick={onClose} aria-label="Close">
          <X size={16} />
        </button>
      </div>

      {!text.trim() && combos.length > 0 && (
        <div className="quickadd-chips" role="list" aria-label="Frequent entries">
          {combos.map(c => {
            const same = c.desc.toLowerCase() === c.category.toLowerCase()
            return (
              <button
                key={`${c.desc}|${c.category}|${c.mode}|${c.type}`}
                type="button"
                role="listitem"
                className="quickadd-chip"
                // Keep the keyboard: a tap on a chip must not blur the box first.
                onMouseDown={e => e.preventDefault()}
                onClick={() => pickCombo(c)}
                aria-label={`${same ? c.category : `${c.desc}, ${c.category}`}, ${c.mode}${c.type === 'Income' ? ', income' : ''}`}
              >
                {same ? c.category : c.desc}
                <span className="quickadd-chip-sub"> · {same ? c.mode : `${c.category} · ${c.mode}`}</span>
              </button>
            )
          })}
        </div>
      )}

      {completions.length > 0 && (
        <div className="quickadd-suggest" aria-label="Complete the word">
          {completions.map(w => (
            <button
              key={`${w.kind}:${w.label}`}
              type="button"
              className="quickadd-suggest-btn"
              onMouseDown={e => e.preventDefault()}
              onClick={() => {
                setText(w.line)
                caretRef.current = w.line.length
              }}
              aria-label={`Use ${w.kind} ${w.label}`}
            >
              {w.label}
            </button>
          ))}
        </div>
      )}

      <div className="quickadd-foot">
        {parsed?.matched ? (
          <span className="quickadd-preview">
            <span className="quickadd-split">{quickAddSummary({ ...parsed, mode: mode || null }, '')}</span>
            {missing.length > 0 ? (
              <span className="quickadd-missing">needs {missing.join(' and ')}</span>
            ) : null}
          </span>
        ) : (
          <span className="quickadd-hint">amount · what it was · category · account</span>
        )}

        <span className="quickadd-actions">
          {/* Always reachable, empty box included — this is how you get to a
              transfer, a linked premium, or anything with a note on it. */}
          <button type="button" className="btn btn-sm btn-cancel" onClick={() => onExpand(draft())}>
            Form
          </button>
          <button
            type="button"
            className="btn btn-sm quickadd-go"
            onClick={save}
            disabled={!ready}
          >
            {pending > 0 ? `Add · ${pending}…` : 'Add'}
          </button>
        </span>
      </div>
    </div>
  )
}

/** Local time. `toISOString()` is UTC and reads as yesterday until 05:30 IST. */
function todayIso(): string {
  return localIsoDate()
}
