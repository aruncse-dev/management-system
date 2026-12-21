import { createHash } from 'crypto'
import { launchLogScript } from '@fintracker-vault/ui'
import Document, { DocumentContext, DocumentProps, Head, Html, Main, NextScript } from 'next/document'
import type { ClientAuthEnv } from '../clientAuthEnv'

type Props = DocumentProps & { authEnv: ClientAuthEnv }

const cspHash = (script: string) => `'sha256-${createHash('sha256').update(script, 'utf8').digest('base64')}'`

export default class MyDocument extends Document<Props> {
  static async getInitialProps(ctx: DocumentContext) {
    const initialProps = await Document.getInitialProps(ctx)
    const authEnv: ClientAuthEnv = {
      googleClientId: String(
        process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID ||
          process.env.VITE_GOOGLE_CLIENT_ID ||
          process.env.GOOGLE_CLIENT_ID ||
          '',
      ).trim(),
    }
    return { ...initialProps, authEnv }
  }

  render() {
    const safeAuthEnv = this.props.authEnv
    const payload = JSON.stringify(safeAuthEnv).replace(/</g, '\\u003c')
    const bootScript = launchLogScript('fintracker')
    const authEnvScript = `window.__FT_AUTH_ENV=${payload}`
    // Second CSP, next to the header one (packages/shared/config/securityHeaders.cjs):
    // the header allows inline scripts, this allows only these two exact ones.
    // Browsers enforce both, so nothing else can run inline. Dev needs eval/inline
    // for fast refresh, so it is production only. Must stay before both scripts.
    const inlineCsp =
      process.env.NODE_ENV === 'production'
        ? `script-src 'self' https: ${cspHash(bootScript)} ${cspHash(authEnvScript)}`
        : null
    return (
      <Html lang="en" className="with-app-shell">
        <Head>
          {/* First thing on the page: records each launch step so a hang can be diagnosed. */}
          {inlineCsp ? <meta httpEquiv="Content-Security-Policy" content={inlineCsp} /> : null}
          <script dangerouslySetInnerHTML={{ __html: bootScript }} />
          <link rel="manifest" href="/manifest.json" />
          <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
          <link rel="apple-touch-icon" href="/icon-192.png" />
          <meta name="color-scheme" content="light" />
          <meta name="theme-color" content="#FFFFFF" />
          <meta name="apple-mobile-web-app-capable" content="yes" />
          <meta name="mobile-web-app-capable" content="yes" />
          <meta name="apple-mobile-web-app-status-bar-style" content="default" />
          <meta name="apple-mobile-web-app-title" content="FinTracker" />
        </Head>
        <body className="with-app-shell">
          <script dangerouslySetInnerHTML={{ __html: authEnvScript }} />
          <Main />
          <NextScript />
        </body>
      </Html>
    )
  }
}
