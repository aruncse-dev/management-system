import { useEffect, useMemo, useRef } from 'react'
import { useRouter } from 'next/router'
import { sharedTextToQuickLine } from '@fintracker-vault/utils'
import { useStore } from '../store'
import { useFintrackerModes } from '../context/FintrackerModesContext'
import { expenseCategoriesWithBudget, incomeCategoriesWithBudget } from '../utils'
import { LoadingState } from '../ui'

/** Give up waiting for the account list after this long and use what there is. */
const MODES_WAIT_MS = 2500

/**
 * Web Share Target (manifest `share_target`): Android's Share → FinTracker.
 *
 * A bank SMS or UPI notification becomes a quick-add line — "500 Swiggy HDFC
 * Bank" — and quick add opens with it. Anything else lands as the description.
 * Nothing is saved here: the line waits in the box for a look and an Enter.
 */
export default function ShareTarget() {
  const router = useRouter()
  const { state } = useStore()
  const { paymentModeOptions, loading } = useFintrackerModes()
  const done = useRef(false)

  const lists = useMemo(
    () => ({
      categories: [...new Set([...expenseCategoriesWithBudget(state.budget), ...incomeCategoriesWithBudget(state.budget)])],
      modes: paymentModeOptions,
    }),
    [state.budget, paymentModeOptions],
  )

  const shared = useMemo(() => {
    const q = router.query
    const pick = (k: string) => (typeof q[k] === 'string' ? (q[k] as string) : '')
    // Some apps put the message in `title`, some in `text`, a link in `url`.
    return [pick('text') || pick('title'), pick('text') ? '' : pick('url')].filter(Boolean).join(' ').slice(0, 1000)
  }, [router.query])

  useEffect(() => {
    if (!router.isReady || done.current) return
    const go = () => {
      if (done.current) return
      done.current = true
      const line = shared ? sharedTextToQuickLine(shared, lists) : ''
      void router.replace({ pathname: '/monthly', query: { tab: 'dash', quick: '1', ...(line ? { q: line } : {}) } })
    }
    // The account names decide which source an SMS is about; wait for them.
    if (!loading && paymentModeOptions.length) {
      go()
      return
    }
    const t = setTimeout(go, MODES_WAIT_MS)
    return () => clearTimeout(t)
  }, [router, router.isReady, shared, lists, loading, paymentModeOptions.length])

  return (
    <div className="pg">
      <LoadingState />
    </div>
  )
}
