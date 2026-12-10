/**
 * Expense categories that record money leaving an account but are NOT new
 * spending.
 *
 * Card purchases are already logged as Expenses under their real category
 * (Groceries, Subscriptions…) when they happen. Paying the card bill later is
 * logged as an Expense under `Credit Repayment` so the bank account's balance
 * stays right — but counting it in spend totals would count the same money
 * twice (once on the swipe, once on the bill).
 *
 * `Plot Purchase` is money moved into land (tracked as an asset under
 * Investments), not consumption.
 *
 * Rows in these categories still reduce the paying account's balance; they are
 * only left out of spend totals, budget totals and the income/expense trend.
 */
export const NON_SPEND_EXPENSE_CATEGORIES: readonly string[] = ['Credit Repayment', 'Plot Purchase']

const NON_SPEND_LOWER = new Set(NON_SPEND_EXPENSE_CATEGORIES.map((c) => c.toLowerCase()))

/** True when an Expense row in this category is real spending. */
export function isSpendCategory(category: string | null | undefined): boolean {
  return !NON_SPEND_LOWER.has(String(category ?? '').trim().toLowerCase())
}
