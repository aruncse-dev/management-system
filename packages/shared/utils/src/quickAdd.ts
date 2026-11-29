import { MNS } from '@fintracker-vault/config';
import { moneyAmount } from './validators';

/**
 * One-line transaction entry.
 *
 *     <amount>  <description…>  <category>  <mode>
 *     500 Vegetables Cash
 *     100 Auto Travel Cash
 *     100 Temple VIsit Travel HDFC Bank
 *
 * Resolved from **both ends inward**, never by scanning loose tokens. Category
 * and mode are frequently several words — "HDFC Bank", "Food/Eating Out" — and
 * so are descriptions: "Temple VIsit Travel HDFC Bank" is four tokens that
 * split three ways, and only the fact that mode and category are drawn from
 * *known lists* tells you where the cuts go. Matching the longest suffix
 * against those lists is the whole trick; a bag-of-words scan cannot do it.
 *
 * Nothing is guessed. A word that matches no category leaves the category
 * empty for the form to ask about, rather than being filed under something
 * plausible — a wrong category is worse than a blank one, because it is
 * invisible afterwards.
 *
 * Pure and list-driven: the caller passes the *live* categories and payment
 * modes it already holds, so budget-derived categories and newly added
 * accounts work without this file knowing they exist.
 */

const MAX_PHRASE_WORDS = 4;

export type QuickAddLists = {
  /** Live expense + income categories, including budget-derived names. */
  categories: readonly string[];
  /** Live payment sources — accounts and credit names. */
  modes: readonly string[];
  /** Categories that make a row Income rather than Expense. */
  incomeCategories?: readonly string[];
  /** Defaults to now. Injected so the parse is testable. */
  today?: Date;
};

export type QuickAddResult = {
  /** Storable amount string, or null when absent or unusable. */
  amount: string | null;
  /** `yyyy-mm-dd`, or null when the line named no date (caller uses its own default). */
  date: string | null;
  /** Exact name from `categories`, or null when nothing matched. */
  category: string | null;
  /** Exact name from `modes`, or null when nothing matched. */
  mode: string | null;
  /** Free text, as typed. Falls back to the category when only a category was given. */
  desc: string | null;
  type: 'Expense' | 'Income';
  /** True once anything at all was recognised — lets the caller ignore noise. */
  matched: boolean;
};

function isoOf(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

/** Indian and Western digit grouping, checked whole: `1,200`, `1,20,000`, `12,345,678`. */
const GROUPED = /^(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/;
const PLAIN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

/** Unit words and suffixes: thousand, lakh, crore. */
const UNITS: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  l: 1e5,
  lac: 1e5,
  lacs: 1e5,
  lakh: 1e5,
  lakhs: 1e5,
  cr: 1e7,
  crore: 1e7,
  crores: 1e7,
};

/** True for a word that only scales the number before it ("2 lakh"). */
export function isAmountUnitWord(word: string): boolean {
  return Object.prototype.hasOwnProperty.call(UNITS, word.trim().toLowerCase());
}

/**
 * One typed amount → a number, else NaN.
 *
 *     500 · 1,200 · 1,20,000 · ₹500 · Rs.500 · 500rs · 500/-
 *     1.5k · 50k · 2L · 2l · 2lakh · 1cr · 1.25cr
 *
 * Refused rather than guessed: badly grouped commas (`1,2,00`, `12,00`),
 * stacked units (`2kk`), units with no number (`k`), anything else glued on
 * (`2m`, `1e3`, `5k5`). A wrong amount is the one mistake a quick entry must
 * not make silently.
 */
function toNumber(word: string): number {
  let w = word.trim().toLowerCase();
  w = w.replace(/^(?:₹|\$|rs\.?|inr)\s*/, '').replace(/\/-$/, '').replace(/(?:rs|inr)\.?$/, '');
  const unit = /^(.*?)(k|thousand|l|lacs?|lakhs?|cr|crores?)$/.exec(w);
  let scale = 1;
  if (unit && unit[1]) {
    w = unit[1];
    scale = UNITS[unit[2]];
  }
  let digits: string;
  if (PLAIN.test(w)) digits = w;
  else if (GROUPED.test(w)) digits = w.replace(/,/g, '');
  else return NaN;
  const n = parseFloat(digits) * scale;
  // Shorthand is for round figures; 1.2345k is a typo, not ₹1,234.50.
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

/**
 * A whole typed amount ("1.5k", "2 lakh", "1,200") as a positive number, or
 * null. For amount fields that should take the same shorthand as quick add.
 */
export function parseAmountShorthand(text: string): number | null {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 2) return null;
  let n = toNumber(words[0]);
  if (words.length === 2) {
    if (!isAmountUnitWord(words[1]) || !PLAIN.test(words[0].replace(/^(?:₹|rs\.?)/i, ''))) return null;
    n *= UNITS[words[1].toLowerCase()];
  }
  const s = Number.isFinite(n) ? moneyAmount(n) : null;
  return s === null ? null : Number(s);
}

/**
 * Longest suffix of `words` matching one of `options`, case-insensitively.
 *
 * Exact beats prefix deliberately. "hdfc" is both the whole name of the HDFC
 * card and the start of "HDFC Bank"; treating the prefix as a match would send
 * every `… hdfc` line to the bank account and silently misfile every card
 * spend. Typing the full "HDFC Bank" still reaches the bank, because that is a
 * longer suffix and longer wins.
 */
function matchSuffix(
  words: readonly string[],
  options: readonly string[],
): { value: string; used: number } | null {
  const max = Math.min(MAX_PHRASE_WORDS, words.length);
  for (let n = max; n >= 1; n--) {
    const phrase = words.slice(words.length - n).join(' ').toLowerCase();
    const exact = options.find((o) => o.trim().toLowerCase() === phrase);
    if (exact) return { value: exact, used: n };
  }
  for (let n = max; n >= 1; n--) {
    const phrase = words.slice(words.length - n).join(' ').toLowerCase();
    const starts = options.filter((o) => o.trim().toLowerCase().startsWith(phrase));
    // Only when it is unambiguous. Two candidates means the caller should ask,
    // and leaving the field blank is how it gets asked.
    if (starts.length === 1) return { value: starts[0], used: n };
  }
  return null;
}

const MONTH_INDEX = new Map(MNS.map((m, i) => [m.toLowerCase(), i]));

/**
 * Pull an explicit date out of `words`, returning the remaining words.
 *
 * Run before the amount, because every date form contains digits that would
 * otherwise be read as money. Only explicit forms count — a bare number is an
 * amount, so `100 Auto Travel Cash` is ₹100 and never the 100th.
 */
function extractDate(
  words: string[],
  today: Date,
): { date: string | null; rest: string[] } {
  const lower = words.map((w) => w.toLowerCase().replace(/[,]/g, ''));

  for (let i = 0; i < words.length; i++) {
    if (lower[i] === 'today') {
      return { date: isoOf(today), rest: words.filter((_, j) => j !== i) };
    }
    if (lower[i] === 'yesterday' || lower[i] === 'ytd') {
      const d = new Date(today);
      d.setDate(d.getDate() - 1);
      return { date: isoOf(d), rest: words.filter((_, j) => j !== i) };
    }
    // d/m or d-m, with an optional year.
    const slash = /^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2}|\d{4}))?$/.exec(lower[i]);
    if (slash) {
      const day = parseInt(slash[1], 10);
      const mon = parseInt(slash[2], 10) - 1;
      const yr = slash[3]
        ? slash[3].length === 2
          ? 2000 + parseInt(slash[3], 10)
          : parseInt(slash[3], 10)
        : today.getFullYear();
      if (day >= 1 && day <= 31 && mon >= 0 && mon <= 11) {
        return { date: isoOf(new Date(yr, mon, day)), rest: words.filter((_, j) => j !== i) };
      }
    }
    // "18 sep" or "sep 18", either order, optional trailing year.
    const asDay = /^(\d{1,2})$/.test(lower[i]) ? parseInt(lower[i], 10) : NaN;
    const asMon = MONTH_INDEX.get(lower[i].slice(0, 3));
    if (Number.isFinite(asDay) && asDay >= 1 && asDay <= 31 && i + 1 < words.length) {
      const m = MONTH_INDEX.get(lower[i + 1].slice(0, 3));
      if (m !== undefined) {
        return {
          date: isoOf(new Date(today.getFullYear(), m, asDay)),
          rest: words.filter((_, j) => j !== i && j !== i + 1),
        };
      }
    }
    if (asMon !== undefined && i + 1 < words.length && /^\d{1,2}$/.test(lower[i + 1])) {
      const day = parseInt(lower[i + 1], 10);
      if (day >= 1 && day <= 31) {
        return {
          date: isoOf(new Date(today.getFullYear(), asMon, day)),
          rest: words.filter((_, j) => j !== i && j !== i + 1),
        };
      }
    }
  }
  return { date: null, rest: words };
}

const INCOME_PREFIXES = ['got', 'received', 'recd', '+'];

export function parseQuickAdd(text: string, lists: QuickAddLists): QuickAddResult {
  const today = lists.today ?? new Date();
  const empty: QuickAddResult = {
    amount: null,
    date: null,
    category: null,
    mode: null,
    desc: null,
    type: 'Expense',
    matched: false,
  };

  // A pasted or shared bank SMS / UPI alert reads nothing like the grammar
  // below; it has its own reader.
  const sms = parseBankSms(text, lists);
  if (sms) return sms;

  let words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return empty;

  // An explicit income marker, consumed so it never lands in the description.
  let incomeMarker = false;
  const first = words[0].toLowerCase();
  if (INCOME_PREFIXES.includes(first)) {
    incomeMarker = true;
    words = words.slice(1);
  } else if (first.startsWith('+') && Number.isFinite(toNumber(first.slice(1)))) {
    incomeMarker = true;
    words = [first.slice(1), ...words.slice(1)];
  }

  const { date, rest } = extractDate(words, today);
  words = rest;

  const modeHit = matchSuffix(words, lists.modes);
  if (modeHit) words = words.slice(0, words.length - modeHit.used);

  const catHit = matchSuffix(words, lists.categories);
  if (catHit) words = words.slice(0, words.length - catHit.used);

  // The amount leads. Taking only a leading number — rather than hunting for
  // one anywhere — keeps "Temple 2 Visit" a description instead of ₹2.
  let amount: string | null = null;
  if (words.length > 0) {
    let n = toNumber(words[0]);
    // "2 lakh Car HDFC": the unit is its own word.
    if (Number.isFinite(n) && words.length > 1 && isAmountUnitWord(words[1]) && PLAIN.test(words[0])) {
      n = Math.round(n * UNITS[words[1].toLowerCase()] * 100) / 100;
      words = [words[0], ...words.slice(2)];
    }
    if (Number.isFinite(n)) {
      // Rejected rather than coerced: `moneyAmount` returns null for ≤ 0 and
      // for anything too large, so a typo leaves the field blank instead of
      // writing a ₹0 row that nothing downstream re-checks.
      amount = moneyAmount(n);
      words = words.slice(1);
    }
  }

  // Whatever survived is the description. When nothing did, the category is
  // the description — "500 Vegetables Cash" means a vegetables spend, and
  // repeating the word is exactly what a person would have typed.
  const descText = words.join(' ').trim();
  const desc = descText || catHit?.value || null;

  const incomeCats = (lists.incomeCategories ?? []).map((c) => c.trim().toLowerCase());
  const type: 'Expense' | 'Income' =
    incomeMarker || (catHit && incomeCats.includes(catHit.value.trim().toLowerCase()))
      ? 'Income'
      : 'Expense';

  return {
    amount,
    date,
    category: catHit?.value ?? null,
    mode: modeHit?.value ?? null,
    desc,
    type,
    matched: Boolean(amount || date || catHit || modeHit || descText),
  };
}

/** The split, for the preview line under the input. Empty when nothing parsed. */
export function quickAddSummary(r: QuickAddResult, currency = '₹'): string {
  return [
    r.amount ? `${currency}${r.amount}` : null,
    r.desc,
    r.category,
    r.mode,
    r.date,
  ]
    .filter(Boolean)
    .join(' · ');
}

// ---------------------------------------------------------------------------
// Bank SMS / UPI notifications
// ---------------------------------------------------------------------------

const SMS_AMOUNT = /(?:₹|\brs\.?|\binr)\s*((?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d{1,2})?)/i;
const SMS_DEBIT = /\b(debited|spent|paid|sent|withdrawn|purchase|debit|dr\.?|charged|transferred)\b/i;
const SMS_CREDIT = /\b(credited|received|deposited|refund(?:ed)?|cr\.?)\b/i;
/** Something only a bank message says — keeps a long typed line out of this path. */
const SMS_CONTEXT = /\b(a\/c|acct|account|card|upi|vpa|imps|neft|bank|avl|avbl|ref|txn|bal)\b|@[a-z]/i;

/** "AMAZON PAY" → "Amazon Pay"; "swiggy" → "Swiggy". Keeps short all-caps words like "IRCTC" readable. */
function tidyMerchant(raw: string): string {
  return raw
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .map((w) => (w.length <= 3 && /^[A-Z]+$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join(' ');
}

/** The payee: a VPA's handle, or the words after "at" / "to" / "towards" / "from". */
function smsMerchant(text: string): string | null {
  const vpa = /\b(?:to|from|by)\s+(?:vpa\s+)?([a-z0-9][a-z0-9._-]*)@[a-z][a-z0-9.-]*/i.exec(text);
  if (vpa) {
    // "paytm-12345678@ptys" → "paytm"; "swiggy.stores@axb" → "swiggy stores".
    const handle = vpa[1].replace(/[-_.]?\d{4,}.*$/, '').replace(/[._-]+/g, ' ').trim();
    if (handle && !/^\d+$/.test(handle)) return tidyMerchant(handle);
  }
  const named =
    /\b(?:at|to|towards|from|info:?)\s+(?!a\/c\b|ac\b|acct\b|account\b|your\b|vpa\b|card\b|xx)([A-Za-z][A-Za-z0-9&'.* -]{1,40}?)(?=\s+(?:on|via|ref|refno|upi|avl|avbl|bal|dated|using|thru|through|txn|if|from|not)\b|[.,;(]|\s*-\s|$)/i.exec(
      text,
    );
  if (named) {
    const m = named[1].replace(/[*.\s-]+$/, '').trim();
    if (m && !/^(?:a\/c|account|card)\b/i.test(m)) return tidyMerchant(m);
  }
  return null;
}

function wordsOf(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * The payment source the message is about, if exactly one fits best.
 * A source matches when every word of its name is in the text ("HDFC Bank"
 * needs both words), or its name carries the masked digits ("…1234").
 * Longest name wins; a tie is no answer.
 */
function smsMode(text: string, modes: readonly string[]): string | null {
  const have = new Set(wordsOf(text));
  const tail = /\b(?:x+|\*+|ending\s*(?:with)?\s*|no\.?\s*x*)(\d{3,6})\b/i.exec(text)?.[1];
  let best: { value: string; score: number } | null = null;
  let tie = false;
  for (const m of modes) {
    const mw = wordsOf(m);
    if (!mw.length) continue;
    let score = 0;
    if (tail && m.replace(/\D/g, '').endsWith(tail.slice(-4))) score = 100;
    else if (mw.every((w) => have.has(w))) score = mw.length;
    if (!score) continue;
    if (!best || score > best.score) {
      best = { value: m, score };
      tie = false;
    } else if (score === best.score) tie = true;
  }
  return best && !tie ? best.value : null;
}

/**
 * Reads a typical Indian bank SMS or UPI notification:
 *
 *     Rs.500.00 debited from A/c XX1234 on 12-11-26 to VPA swiggy@icici (UPI Ref 1234)
 *     INR 1,250.00 spent on HDFC Bank Card XX1234 at AMAZON on 2026-11-12
 *     Sent Rs.250 from Kotak Bank AC X5678 to ramesh@okhdfc on 12-11
 *
 * → amount, the merchant as the description, and the account when one of the
 * org's payment sources fits. Category is left for the person: a merchant name
 * says little about what was bought. Null when the text is not such a message,
 * so ordinary quick-add lines never reach this.
 */
export function parseBankSms(text: string, lists: QuickAddLists): QuickAddResult | null {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (t.split(' ').length < 6 || !SMS_CONTEXT.test(t)) return null;
  const amt = SMS_AMOUNT.exec(t);
  if (!amt) return null;
  const debit = SMS_DEBIT.test(t);
  const credit = SMS_CREDIT.test(t);
  if (!debit && !credit) return null;
  const amount = moneyAmount(Number(amt[1].replace(/,/g, '')));
  if (!amount) return null;
  // "credited to your a/c … debited from …" is rare; a debit word wins.
  const type: 'Expense' | 'Income' = debit ? 'Expense' : 'Income';
  const merchant = smsMerchant(t);
  const mode = smsMode(t, lists.modes);
  const cat = merchant
    ? lists.categories.find((c) => c.trim().toLowerCase() === merchant.toLowerCase()) ?? null
    : null;
  return {
    amount,
    date: null,
    category: cat,
    mode,
    desc: merchant,
    type,
    matched: true,
  };
}

/**
 * Shared text → a quick-add line: "500 Swiggy HDFC Bank" for a recognised
 * bank message, else the text itself (cut to a sensible length) so it lands
 * as the description. Never saved by itself.
 */
export function sharedTextToQuickLine(text: string, lists: QuickAddLists): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  const sms = parseBankSms(t, lists);
  if (!sms) return t.slice(0, 80);
  return [sms.type === 'Income' ? 'got' : '', sms.amount, sms.desc, sms.category, sms.mode]
    .filter(Boolean)
    .join(' ');
}
