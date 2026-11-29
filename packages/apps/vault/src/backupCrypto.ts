/**
 * Encrypted vault backup, done entirely in the browser.
 *
 * The server hands over the decrypted vault (only right after an unlock); the
 * passphrase never leaves this page. Format, version 1:
 *
 *   {
 *     format: 'vault-backup', version: 1, created_at,
 *     kdf:    { name: 'PBKDF2', hash: 'SHA-256', iterations, salt },   // salt: base64, 16 bytes
 *     cipher: { name: 'AES-GCM', length: 256, iv },                    // iv:   base64, 12 bytes
 *     ciphertext                                                        // base64; last 16 bytes = GCM tag
 *   }
 *
 * The plaintext is the JSON the server's `exportAll` returned.
 */

export const BACKUP_FORMAT = 'vault-backup'
export const BACKUP_VERSION = 1
export const PBKDF2_ITERATIONS = 310_000
export const MIN_PASSPHRASE = 10

export type EncryptedBackup = {
  format: typeof BACKUP_FORMAT
  version: typeof BACKUP_VERSION
  created_at: string
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string }
  cipher: { name: 'AES-GCM'; length: 256; iv: string }
  ciphertext: string
}

function toBase64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

async function deriveKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  )
}

export async function encryptBackup(data: unknown, passphrase: string): Promise<EncryptedBackup> {
  if (!globalThis.crypto?.subtle) throw new Error('This browser cannot encrypt files (needs a secure https page).')
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS)
  const plain = new TextEncoder().encode(JSON.stringify(data))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain))
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    created_at: new Date().toISOString(),
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: PBKDF2_ITERATIONS, salt: toBase64(salt) },
    cipher: { name: 'AES-GCM', length: 256, iv: toBase64(iv) },
    ciphertext: toBase64(ct),
  }
}

/** Save a JSON object as a file download. */
export function downloadJson(filename: string, obj: unknown) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** Node script that decrypts a backup file — shown in the page as the restore note. */
export const DECRYPT_SNIPPET = `// node decrypt-vault.mjs vault-backup-YYYY-MM-DD.json > vault.json
import { readFileSync } from 'node:fs'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
const f = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const rl = createInterface({ input: process.stdin, output: process.stderr })
const pass = await rl.question('Passphrase: '); rl.close()
const key = pbkdf2Sync(pass, Buffer.from(f.kdf.salt, 'base64'), f.kdf.iterations, 32, 'sha256')
const ct = Buffer.from(f.ciphertext, 'base64')
const d = createDecipheriv('aes-256-gcm', key, Buffer.from(f.cipher.iv, 'base64'))
d.setAuthTag(ct.subarray(ct.length - 16))
process.stdout.write(Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]))`
