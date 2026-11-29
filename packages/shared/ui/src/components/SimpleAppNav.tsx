import { useMemo, useState, type ReactNode } from 'react'
import { LogOut } from 'lucide-react'
import { runAfterSheetsClose, useSheetHistory } from './sheetHistory'

const AUTH_GOOGLE_COOKIE = 'ft_google_authed'

/** Clears FinTracker-style Google session cookie + lock state and reloads (client-only guard). */
export function performGoogleAppLogout() {
  document.cookie = `${AUTH_GOOGLE_COOKIE}=; path=/; max-age=0; samesite=lax`
  window.location.reload()
}

export type SimpleAppNavItem = {
  path: string
  label: string
  icon: ReactNode
}

export type SimpleAppNavSection = {
  heading: string
  items: SimpleAppNavItem[]
}

export type SimpleAppNavProps = {
  appName: string
  iconSrc: string
  iconAlt?: string
  barTitle: string
  currentPath: string
  onNavigate: (path: string) => void
  sections: SimpleAppNavSection[]
  settingsItem?: SimpleAppNavItem
  onLogout?: () => void
  /** Shown at the bottom of the drawer, e.g. "f215a3f · 22 Nov, 16:47" — which deploy is running. */
  buildLabel?: string
  /** Extra title-bar buttons, left of the menu button (e.g. search). */
  actions?: ReactNode
}

export default function SimpleAppNav({
  appName,
  iconSrc,
  iconAlt = '',
  barTitle,
  currentPath,
  onNavigate,
  sections,
  settingsItem,
  onLogout,
  buildLabel,
  actions,
}: SimpleAppNavProps) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false)
  // Android Back closes the drawer / logout prompt instead of leaving the page.
  useSheetHistory(drawerOpen, () => setDrawerOpen(false))
  useSheetHistory(logoutConfirmOpen, () => setLogoutConfirmOpen(false))

  const normalizedPath = useMemo(() => (currentPath || '/').toLowerCase(), [currentPath])

  function go(path: string) {
    // Close first, then navigate once the drawer's Back entry is gone — so Back
    // from the new page returns to the old one, not to a closed drawer.
    setDrawerOpen(false)
    runAfterSheetsClose(() => onNavigate(path))
  }

  function isActive(path: string) {
    return normalizedPath === path.toLowerCase()
  }

  return (
    <>
      <nav className="nav">
        <span className="nav-b" style={{ display: 'flex', alignItems: 'center', gap: 7, flexShrink: 0 }}>
          <span className="nav-app-icon-wrap" aria-hidden={!iconAlt}>
            <img src={iconSrc} alt={iconAlt} className="nav-app-icon" />
          </span>
          <span style={{ fontSize: 13, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase' }}>{barTitle}</span>
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {actions}
          <button type="button" className="nav-hamburger" onClick={() => setDrawerOpen(true)} aria-label="Open menu">
            ☰
          </button>
        </span>
      </nav>
      {drawerOpen && <div className="nav-overlay" onClick={() => setDrawerOpen(false)} role="presentation" />}
      <div className={`nav-drawer${drawerOpen ? ' open' : ''}`}>
        <div className="nav-drawer-hd">
          <span className="nav-b" style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <span className="nav-app-icon-wrap nav-app-icon-wrap--drawer" aria-hidden={!iconAlt}>
              <img src={iconSrc} alt={iconAlt} className="nav-app-icon" />
            </span>
            {appName}
          </span>
          <button type="button" className="modal-close" onClick={() => setDrawerOpen(false)} aria-label="Close menu">
            ×
          </button>
        </div>
        {sections.map(section => (
          <div key={section.heading} style={{ paddingTop: 8, paddingBottom: 6 }}>
            <div
              style={{
                fontSize: 12,
                fontWeight: 550,
                color: 'var(--muted)',
                textTransform: 'uppercase',
                letterSpacing: '.04em',
                padding: '8px 14px 4px 14px',
                marginBottom: 2,
              }}
            >
              {section.heading}
            </div>
            {section.items.map(item => (
              <button
                key={item.path}
                type="button"
                className={`nav-drawer-item${isActive(item.path) ? ' active' : ''}`}
                onClick={() => go(item.path)}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        ))}
        <div style={{ paddingTop: 12, paddingBottom: 8 }}>
          {settingsItem && (
            <button
              type="button"
              className={`nav-drawer-item${isActive(settingsItem.path) ? ' active' : ''}`}
              onClick={() => go(settingsItem.path)}
            >
              {settingsItem.icon}
              <span>{settingsItem.label}</span>
            </button>
          )}
          <button type="button" className="nav-drawer-item" onClick={() => setLogoutConfirmOpen(true)}>
            <LogOut size={18} />
            <span>Logout</span>
          </button>
        </div>
        <div className="nav-drawer-build">
          {buildLabel ? <span>Build {buildLabel} · </span> : null}
          <a href="/launch-log.html">Launch log</a>
        </div>
      </div>

      {logoutConfirmOpen && (
        <div
          className="modal-bg open"
          onClick={() => setLogoutConfirmOpen(false)}
          style={{ alignItems: 'center', padding: '24px 16px' }}
          role="presentation"
        >
          <div
            className="card"
            onClick={e => e.stopPropagation()}
            style={{
              width: 'min(100%, 360px)',
              padding: 16,
              borderRadius: 16,
              boxShadow: '0 18px 48px rgba(15, 23, 42, 0.18)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text)', fontWeight: 600, fontSize: 16 }}>
                  <LogOut size={18} />
                  Logout app?
                </div>
                <div style={{ marginTop: 6, fontSize: 13, lineHeight: 1.5, color: 'var(--muted)' }}>
                  This clears only the {appName} session on this device. It will not log you out of Google.
                </div>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={() => setLogoutConfirmOpen(false)}
                style={{ background: 'var(--bg)', color: 'var(--text)' }}
                aria-label="Close"
              >
                ×
              </button>
            </div>

            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="settings-action-btn" onClick={() => setLogoutConfirmOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="settings-action-btn"
                onClick={() => {
                  setLogoutConfirmOpen(false)
                  if (onLogout) onLogout()
                  else performGoogleAppLogout()
                }}
                style={{ borderColor: 'rgba(239,68,68,.25)', color: 'var(--red)' }}
              >
                Logout
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
