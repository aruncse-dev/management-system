/**
 * Expense categories that record money leaving an account but are NOT
 * spending — e.g. a card-bill payment (the purchases were already logged as
 * Expenses) or a plot payment (the money became an asset).
 *
 * Which categories count is a per-org setting
 * (`settings.fintracker.nonSpendCategories`, edited under Settings → Spending),
 * not a list in code. Rows in those categories still reduce the paying
 * account's balance; they are only left out of spend totals, budget totals and
 * the income/expense trend.
 */
export function isSpendCategory(
  category: string | null | undefined,
  nonSpendCategories: readonly string[] = [],
): boolean {
  if (nonSpendCategories.length === 0) return true
  const c = String(category ?? '').trim().toLowerCase()
  return !nonSpendCategories.some((n) => n.trim().toLowerCase() === c)
}
