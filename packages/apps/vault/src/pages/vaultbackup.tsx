import { useState } from 'react'
import { Download, ShieldCheck } from 'lucide-react'
import { indiaToday } from '@fintracker-vault/utils'
import { api } from '../api'
import { FormField, SectionBlock, Spacer } from '../ui'
import { useVaultLock } from '../vaultLock'
import { useVaultToast } from '../components/VaultToast'
import { DECRYPT_SNIPPET, MIN_PASSPHRASE, PBKDF2_ITERATIONS, downloadJson, encryptBackup } from '../backupCrypto'

/**
 * Encrypted backup of the whole vault.
 *
 * Everything — bank logins, app passwords, people, documents, policies and
 * premiums — is fetched decrypted right after an unlock, encrypted here in the
 * browser with a passphrase only you know, and saved as one file. Losing the
 * server's encryption key or the database then no longer means losing the
 * family's credentials.
 */
export default function VaultBackupPage() {
  const { withUnlock } = useVaultLock()
  const toast = useVaultToast()
  const [pass, setPass] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')

  const run = async () => {
    setError('')
    setDone('')
    if (pass.length < MIN_PASSPHRASE) return setError(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`)
    if (pass !== confirm) return setError('The two passphrases do not match.')
    setBusy(true)
    try {
      const data = await withUnlock(() => api.exportAll())
      if (!data) return
      const file = await encryptBackup(data, pass)
      const name = `vault-backup-${indiaToday()}.json`
      downloadJson(name, file)
      setDone(name)
      setPass('')
      setConfirm('')
      toast.show('Backup downloaded')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Backup failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ui-kit-page-shell" style={{ paddingTop: 0 }}>
      <SectionBlock title="Encrypted backup" icon={<ShieldCheck size={16} />}>
        <div className="ui-stack" style={{ gap: 12 }}>
          <div style={{ fontSize: 13, color: 'var(--text)', lineHeight: 1.5 }}>
            Download everything in this vault — bank logins, app passwords, people, documents and
            policies — as one file locked with a passphrase. The file is encrypted on this phone;
            the passphrase is never sent anywhere.
          </div>
          <FormField label={`Passphrase (at least ${MIN_PASSPHRASE} characters)`}>
            <input
              className="form-inp"
              type="password"
              autoComplete="new-password"
              value={pass}
              onChange={e => setPass(e.target.value)}
              aria-label="Passphrase"
            />
          </FormField>
          <FormField label="Type it again">
            <input
              className="form-inp"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={e => setConfirm(e.target.value)}
              aria-label="Confirm passphrase"
            />
          </FormField>
          {error && <div className="settings-alert" role="alert">⚠ {error}</div>}
          {done && (
            <div style={{ fontSize: 13, color: '#166534', background: '#ECFDF5', border: '1px solid #BBF7D0', borderRadius: 12, padding: '10px 12px' }}>
              Saved <strong>{done}</strong>. Keep it somewhere safe (not only on this phone), and the
              passphrase somewhere separate. Without the passphrase the file cannot be opened.
            </div>
          )}
          <button type="button" className="ui-kit-btn ui-kit-btn--solid" onClick={() => void run()} disabled={busy}>
            <Download size={16} />
            <span>{busy ? 'Preparing…' : 'Download encrypted backup'}</span>
          </button>
        </div>
      </SectionBlock>
      <Spacer size={12} />
      <SectionBlock title="How to restore or read it">
        <div style={{ display: 'grid', gap: 8, fontSize: 12, color: 'var(--muted)', lineHeight: 1.55 }}>
          <div>
            There is no restore button yet. The file is standard encryption: PBKDF2-SHA256
            ({PBKDF2_ITERATIONS.toLocaleString('en-IN')} rounds, salt in the file) makes a 256-bit key,
            and AES-GCM (iv in the file; the last 16 bytes of the ciphertext are the tag) unlocks the
            data. Anyone technical can open it with the passphrase, for example with this Node.js
            script:
          </div>
          <pre style={{ margin: 0, padding: 10, borderRadius: 10, background: 'var(--card)', border: '1px solid var(--border)', fontSize: 10.5, overflowX: 'auto', whiteSpace: 'pre' }}>
            {DECRYPT_SNIPPET}
          </pre>
        </div>
      </SectionBlock>
      {toast.node}
    </div>
  )
}
