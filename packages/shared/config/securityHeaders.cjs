/**
 * Security headers for every app (fintracker, vault, staff, admin).
 *
 * Plain CommonJS so each app's `next.config.js` can `require` it:
 *
 *   const { securityHeaders } = require('../../shared/config/securityHeaders.cjs')
 *   async headers() { return [ ...existing, ...securityHeaders({ appDir: __dirname }) ] }
 *
 * Applies to every route: pages, /api, /_next/static and files in public/.
 *
 * Content-Security-Policy, what each part is for:
 *   - Google Identity Services (sign-in button, vault unlock): the script
 *     https://accounts.google.com/gsi/client, its iframe and XHRs under
 *     https://accounts.google.com/gsi/, and its stylesheet /gsi/style.
 *   - Everything else is same-origin: Next chunks, @fontsource fonts (bundled
 *     into /_next/static/media), the service worker, the manifest, /api.
 *   - img-src data:/blob: for CSS-inlined icons and generated files; the vault
 *     also allows any https: image because an app's logo is a URL the user typed.
 *   - Inline scripts: fintracker, vault and staff put two small inline scripts in
 *     `_document` (the launch-log boot script and `window.__FT_AUTH_ENV`). This
 *     header allows 'unsafe-inline' for them, and `_document` adds a second policy
 *     in a <meta http-equiv="Content-Security-Policy"> that lists the exact
 *     sha256 of each one, computed at render time from the same strings it emits.
 *     A browser enforces both policies, so in effect only those two scripts may
 *     run inline (a policy with hashes ignores 'unsafe-inline'). Admin has no
 *     inline scripts, so its header has no 'unsafe-inline' at all.
 *   - /launch-log.html (a static page with one inline script) gets its own policy
 *     with that script's hash, read from public/launch-log.html at build time.
 *   - No 'unsafe-eval' in production. `next dev` needs eval and inline scripts for
 *     fast refresh, so development relaxes script-src (and skips the meta policy).
 */
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const GSI = 'https://accounts.google.com/gsi/'
const GSI_CLIENT = 'https://accounts.google.com/gsi/client'
const GSI_STYLE = 'https://accounts.google.com/gsi/style'

function sha256Source(text) {
  return `'sha256-${crypto.createHash('sha256').update(text, 'utf8').digest('base64')}'`
}

/** Inline `<script>` bodies (no src attribute) in an HTML file. */
function inlineScriptsInHtml(html) {
  const out = []
  const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi
  let m
  while ((m = re.exec(html))) {
    const attrs = m[1] || ''
    if (/\ssrc\s*=/.test(attrs)) continue
    if (/type\s*=\s*["']?application\/(ld\+)?json/i.test(attrs)) continue
    out.push(m[2])
  }
  return out
}

/**
 * @param {object} o
 * @param {boolean} o.dev
 * @param {boolean} [o.inlineScripts] allow inline scripts (narrowed by the meta policy)
 * @param {string[]} [o.scriptHashes] exact inline script hashes (for static pages)
 * @param {string[]} [o.imgSrc] extra img-src sources
 */
function buildCsp({ dev, inlineScripts = false, scriptHashes = [], imgSrc = [] }) {
  const script = ["'self'", GSI_CLIENT, ...scriptHashes]
  if (inlineScripts && scriptHashes.length === 0) script.push("'unsafe-inline'")
  if (dev) script.push("'unsafe-eval'", "'unsafe-inline'")
  const connect = ["'self'", GSI]
  if (dev) connect.push('ws:', 'wss:')
  const directives = [
    ["default-src", ["'self'"]],
    ['script-src', script],
    ['style-src', ["'self'", "'unsafe-inline'", GSI_STYLE]],
    ['img-src', ["'self'", 'data:', 'blob:', ...imgSrc]],
    ['font-src', ["'self'", 'data:']],
    ['connect-src', connect],
    ['frame-src', [GSI]],
    ['worker-src', ["'self'"]],
    ['manifest-src', ["'self'"]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'self'"]],
    ['frame-ancestors', ["'none'"]],
  ]
  const parts = directives.map(([k, v]) => `${k} ${[...new Set(v)].join(' ')}`)
  if (!dev) parts.push('upgrade-insecure-requests')
  return parts.join('; ')
}

const PERMISSIONS_POLICY = [
  'camera=()',
  'microphone=()',
  'geolocation=()',
  'payment=()',
  'usb=()',
  'clipboard-write=(self)',
].join(', ')

/**
 * Header rules for next.config.js `headers()`.
 *
 * @param {object} o
 * @param {string} o.appDir the app's directory (`__dirname` in next.config.js)
 * @param {boolean} [o.inlineScripts] the app's `_document` emits inline scripts
 *   and the matching meta policy (fintracker, vault, staff)
 * @param {string[]} [o.imgSrc] extra img-src sources (vault: 'https:')
 * @param {boolean} [o.dev] defaults to NODE_ENV === 'development'
 */
function securityHeaders({ appDir, inlineScripts = false, imgSrc = [], dev } = {}) {
  const isDev = dev ?? process.env.NODE_ENV === 'development'
  const csp = buildCsp({ dev: isDev, inlineScripts, imgSrc })
  const rules = [
    {
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: csp },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
        { key: 'Permissions-Policy', value: PERMISSIONS_POLICY },
        // Google's sign-in popup must be able to post back to this window.
        { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
        { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
      ],
    },
    {
      // API answers carry personal and financial data: never cache them. A handler
      // that sets its own Cache-Control still wins (it runs after these headers).
      source: '/api/:path*',
      headers: [{ key: 'Cache-Control', value: 'no-store' }],
    },
  ]

  if (appDir) {
    const file = path.join(appDir, 'public', 'launch-log.html')
    if (fs.existsSync(file)) {
      const hashes = inlineScriptsInHtml(fs.readFileSync(file, 'utf8')).map(sha256Source)
      rules.push({
        // Later rules override earlier ones for the same header key.
        source: '/launch-log.html',
        headers: [
          { key: 'Content-Security-Policy', value: buildCsp({ dev: isDev, scriptHashes: hashes, imgSrc }) },
        ],
      })
    }
  }
  return rules
}

module.exports = { securityHeaders, buildCsp, sha256Source, inlineScriptsInHtml, PERMISSIONS_POLICY }
