import type { AppProps } from 'next/app'
import Head from 'next/head'
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/router'
import { AppAuthGate, PwaServiceWorker, formatBuildLabel, Nav, type ModuleId, type NavDynamicMenuSection } from '@fintracker-vault/ui'
import { getAppArea } from '../appPaths'
import { StoreProvider } from '../store'
import { getClientAuthEnv } from '../clientAuthEnv'
import { OrgSwitcher } from '../components/OrgSwitcher'
import { FintrackerModesProvider } from '../context/FintrackerModesContext'
import {
  MENU_CACHE_UPDATED_EVENT,
  readMenuCache,
  refreshMenuCacheInBackground,
  writeMenuCache,
  clearMenuCache,
  type CachedProfileMenuRow,
  fetchProfileShared,
} from '../lib/profileMenuCache'
import { clearSettingsPageCache } from '../lib/settingsPageCache'
import { clearSnapshots } from '../lib/snapshotCache'
import {
  LENDING_SHEET_SLUG_DEFAULT,
  lendingBookLabel,
  normalizeLendingSheetSlug,
} from '../lib/lendingSheetSlug'
import '@fintracker-vault/ui/styles/ui-kit'
// Google Sans (Gboard / Google apps), self-hosted as a variable font (weight +
// optical-size axes; globals.css pins the text optical size). Only the Latin
// + ₹ subsets are fetched.
import '@fontsource-variable/google-sans/opsz.css'
import '../styles/globals.css'

/** Which deploy is running, shown at the bottom of the menu drawer. */
const BUILD_LABEL = formatBuildLabel(process.env.NEXT_PUBLIC_BUILD_SHA, process.env.NEXT_PUBLIC_BUILD_TIME)

/** Empty array ⇒ drawer shows only Settings, UI Kit, Logout (no org menu items). */
function groupNavMenu(menu: CachedProfileMenuRow[] | undefined | null): NavDynamicMenuSection[] {
  if (!menu?.length) return []
  const map = new Map<string, CachedProfileMenuRow[]>()
  for (const m of menu) {
    const arr = map.get(m.sectionLabel) ?? []
    arr.push(m)
    map.set(m.sectionLabel, arr)
  }
  return [...map.entries()].map(([sectionLabel, items]) => ({
    sectionLabel,
    items: [...items]
      .sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label))
      .map(m => ({ id: m.id, label: m.label, icon: m.icon, path: m.path })),
  }))
}

const PAGE_TITLES: Record<ModuleId, string> = {
  overview: 'Overview',
  dashboard: 'Dashboard',
  budget: 'Budget',
  transactions: 'Transactions',
  credits: 'Credits',
  accounts: 'Accounts',
  lending: 'Lending',
  savings: 'Savings',
  subscriptions: 'Subscriptions',
  gold: 'Gold',
  investments: 'Investments',
  stocks: 'Stocks',
  mutualfunds: 'Mutual Funds',
  loans: 'All Loans',
  settings: 'Settings',
}

export default function App({ Component, pageProps }: AppProps) {
  const router = useRouter()
  const [lendingSheet, setLendingSheet] = useState<string>(LENDING_SHEET_SLUG_DEFAULT)
  const [dynamicMenu, setDynamicMenu] = useState<NavDynamicMenuSection[]>([])

  useLayoutEffect(() => {
    const c = readMenuCache()
    if (c?.menu?.length) setDynamicMenu(groupNavMenu(c.menu))
  }, [])

  useEffect(() => {
    const onMenuCacheUpdated = () => {
      const c = readMenuCache()
      setDynamicMenu(groupNavMenu(c?.menu ?? []))
    }
    window.addEventListener(MENU_CACHE_UPDATED_EVENT, onMenuCacheUpdated)
    return () => window.removeEventListener(MENU_CACHE_UPDATED_EVENT, onMenuCacheUpdated)
  }, [])

  const { googleClientId: gid } = getClientAuthEnv()
  const googleClientId = gid

  const moduleFromPath = useMemo<ModuleId | null>(() => {
    const p = router.pathname.toLowerCase()
    if (p === '/dashboard') return 'dashboard'
    if (p === '/overview') return 'overview'
    if (p === '/monthly') {
      const t = router.query.tab
      const tab = typeof t === 'string' ? t : Array.isArray(t) ? t[0] : undefined
      if (tab === 'bud') return 'budget'
      if (tab === 'txns') return 'transactions'
      if (tab === 'cc') return 'credits'
      if (tab === 'acct') return 'accounts'
      return 'dashboard'
    }
    if (p === '/accounts') return 'accounts'
    if (p === '/lending') return 'lending'
    if (p === '/savings' || p === '/savingspage') return 'savings'
    if (p === '/subscriptions') return 'subscriptions'
    if (p === '/gold') return 'gold'
    if (p === '/investments') return 'investments'
    if (p === '/stocks') return 'stocks'
    if (p === '/mutualfunds') return 'mutualfunds'
    if (p === '/loans') return 'loans'
    if (p === '/settings') return 'settings'
    return null
  }, [router.pathname, router.query.tab])

  const goToModule = useCallback(
    (id: ModuleId, lendingSheetForUrl?: string) => {
      const sheet =
        id === 'lending' && lendingSheetForUrl !== undefined ? lendingSheetForUrl : lendingSheet
      const pathByModule: Record<ModuleId, string> = {
        overview: '/overview',
        dashboard: '/monthly?tab=dash',
        budget: '/monthly?tab=bud',
        transactions: '/monthly?tab=txns',
        credits: '/monthly?tab=cc',
        accounts: '/monthly?tab=acct',
        lending:
          sheet && sheet !== LENDING_SHEET_SLUG_DEFAULT
            ? `/lending?sheet=${encodeURIComponent(sheet)}`
            : '/lending',
        savings: '/savings',
        subscriptions: '/subscriptions',
        gold: '/gold',
        investments: '/investments',
        stocks: '/stocks',
        mutualfunds: '/mutualfunds',
        loans: '/loans',
        settings: '/settings',
      }
      const target = pathByModule[id] || '/monthly?tab=dash'
      try {
        router.prefetch(target).catch(() => {
          /* offline or a stale build: the click still navigates */
        })
      } catch {
        /* invalid href */
      }
      void router.push(target).catch(() => {})
    },
    [router, lendingSheet],
  )

  useEffect(() => {
    if (!router.isReady || router.pathname !== '/lending') return
    const q = router.query.sheet
    const s = typeof q === 'string' ? q : Array.isArray(q) ? q[0] : undefined
    if (s) setLendingSheet(normalizeLendingSheetSlug(s))
    else setLendingSheet(LENDING_SHEET_SLUG_DEFAULT)
  }, [router.isReady, router.pathname, router.query.sheet])

  useEffect(() => {
    let cancelled = false
    const cached = readMenuCache()
    if (cached?.menu?.length) {
      refreshMenuCacheInBackground()
      return
    }
    void (async () => {
      try {
        const j = await fetchProfileShared()
        if (cancelled || !j.ok) return
        const menu = (j.data?.menu ?? []) as CachedProfileMenuRow[]
        const integrations = (j.data?.integrations ?? []) as import('../lib/profileMenuCache').CachedIntegrationProvider[]
        writeMenuCache(j.data?.activeOrgId ?? null, menu, integrations)
        setDynamicMenu(groupNavMenu(menu))
      } catch {
        if (!cancelled) setDynamicMenu([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') refreshMenuCacheInBackground()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  useEffect(() => {
    if (!dynamicMenu.length || typeof window === 'undefined') return
    const paths = [
      ...new Set(dynamicMenu.flatMap(s => s.items.map(i => i.path.trim())).filter(Boolean)),
    ].slice(0, 8)
    if (!paths.length) return
    let cancelled = false
    let idleHandle: number | undefined
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined

    const run = () => {
      if (cancelled) return
      for (const p of paths) {
        if (cancelled) return
        try {
          router.prefetch(p).catch(() => {
            /* offline or a stale build: the click still navigates */
          })
        } catch {
          /* invalid href */
        }
      }
    }

    if ('requestIdleCallback' in window) {
      idleHandle = window.requestIdleCallback(run)
    } else {
      timeoutHandle = setTimeout(run, 400)
    }

    return () => {
      cancelled = true
      if (idleHandle !== undefined && 'cancelIdleCallback' in window) {
        window.cancelIdleCallback(idleHandle)
      }
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
    }
  }, [dynamicMenu, router])

  const navigateFromMenu = useCallback(
    (path: string) => {
      const p = path.trim()
      if (!p) return
      try {
        router.prefetch(p).catch(() => {
          /* offline or a stale build: the click still navigates */
        })
      } catch {
        /* invalid href */
      }
      void router.push(p).catch(() => {})
    },
    [router],
  )

  const pageTitle = useMemo(() => {
    if (!moduleFromPath) return 'FinTracker'
    if (moduleFromPath !== 'lending') return PAGE_TITLES[moduleFromPath]
    return lendingSheet !== LENDING_SHEET_SLUG_DEFAULT ? lendingBookLabel(lendingSheet) : PAGE_TITLES.lending
  }, [moduleFromPath, lendingSheet])

  return (
    <>
      <Head>
        <title>{pageTitle}</title>
        <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
      </Head>
      <PwaServiceWorker build={process.env.NEXT_PUBLIC_BUILD_SHA} />
      <AppAuthGate
        appKind="fintracker"
        googleClientId={googleClientId}
        onSignedOut={() => {
          clearSnapshots()
          clearMenuCache()
          clearSettingsPageCache()
        }}
      >
        {({ onLogout }) => {
          const handleLogout = () => {
            clearMenuCache()
            clearSettingsPageCache()
            clearSnapshots()
            onLogout()
          }
          return (
          <StoreProvider>
            <FintrackerModesProvider>
            <div className="with-app-shell">
              {moduleFromPath && (
                <>
                  <Nav
                    module={moduleFromPath}
                    onModule={goToModule}
                    lendingSheet={lendingSheet}
                    onLendingSheet={setLendingSheet}
                    title={pageTitle}
                    appName="FinTracker"
                    area={getAppArea(router.asPath)}
                    onLogout={handleLogout}
                    buildLabel={BUILD_LABEL}
                    dynamicMenu={dynamicMenu}
                    activeAsPath={router.asPath}
                    onNavigatePath={navigateFromMenu}
                  />
                  <OrgSwitcher />
                </>
              )}
              <Component {...pageProps} />
            </div>
            </FintrackerModesProvider>
          </StoreProvider>
          )
        }}
      </AppAuthGate>
    </>
  )
}
