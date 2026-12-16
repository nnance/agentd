// Reads an auto-memory folder for recording: bounded, text only, never following a link out of
// it, and skipping files that look like they hold secrets. Read-only: nothing is written there.
import { createHash } from 'node:crypto'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'

export interface ScanLimits {
  /** Files recorded at most; the rest are skipped (`too many files`). */
  maxFiles: number
  /** Bytes per file at most (`too large`). */
  maxFileBytes: number
  /** Bytes in all at most; files past it are skipped (`total too large`). */
  maxTotalBytes: number
  /** Folder depth at most below the memory folder. */
  maxDepth: number
}

/** Board attachments are at most 4 MB each in one request (0.81 docs, "Attachments"). */
export const DEFAULT_SCAN_LIMITS: ScanLimits = { maxFiles: 200, maxFileBytes: 1024 * 1024, maxTotalBytes: 8 * 1024 * 1024, maxDepth: 4 }

export interface MemoryFile {
  /** Relative to the memory folder, with `/`. */
  path: string
  text: string
  bytes: number
  sha256: string
  mtime: string
}

export interface Skipped {
  path: string
  reason: string
}

export interface ScanResult {
  /** False when the folder isn't there (no memory yet, or the path is wrong). */
  exists: boolean
  files: MemoryFile[]
  skipped: Skipped[]
}

/**
 * Lists and reads the folder's files in path order. Symbolic links are never followed (skipped as
 * `link`), nor is anything whose real path is outside the folder. Text only: UTF-8 without NUL.
 */
export async function scanMemory(dir: string, limits: ScanLimits = DEFAULT_SCAN_LIMITS): Promise<ScanResult> {
  let root: string
  try {
    root = await realpath(dir)
    if (!(await lstat(root)).isDirectory()) return { exists: false, files: [], skipped: [] }
  } catch {
    return { exists: false, files: [], skipped: [] }
  }
  const files: MemoryFile[] = []
  const skipped: Skipped[] = []
  let total = 0
  const walk = async (d: string, depth: number): Promise<void> => {
    const entries = (await readdir(d, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      const abs = join(d, e.name)
      const rel = relative(root, abs).split(sep).join('/')
      if (e.isSymbolicLink()) {
        skipped.push({ path: rel, reason: 'link (not followed)' })
        continue
      }
      if (e.isDirectory()) {
        if (depth >= limits.maxDepth) skipped.push({ path: `${rel}/`, reason: 'too deep' })
        else await walk(abs, depth + 1)
        continue
      }
      if (!e.isFile()) continue
      const secretName = secretFileName(rel)
      if (secretName) {
        skipped.push({ path: rel, reason: secretName })
        continue
      }
      if (files.length >= limits.maxFiles) {
        skipped.push({ path: rel, reason: 'too many files' })
        continue
      }
      const st = await lstat(abs)
      if (st.size > limits.maxFileBytes) {
        skipped.push({ path: rel, reason: `too large (${st.size} bytes)` })
        continue
      }
      if (total + st.size > limits.maxTotalBytes) {
        skipped.push({ path: rel, reason: 'total too large' })
        continue
      }
      const real = await realpath(abs)
      if (real !== abs && !real.startsWith(root + sep)) {
        skipped.push({ path: rel, reason: 'outside the memory folder' })
        continue
      }
      const buf = await readBounded(abs, limits.maxFileBytes)
      if (buf.includes(0)) {
        skipped.push({ path: rel, reason: 'not text' })
        continue
      }
      const text = new TextDecoder('utf-8', { fatal: false }).decode(buf)
      if (text.includes('�')) {
        skipped.push({ path: rel, reason: 'not text' })
        continue
      }
      const secret = secretContent(text)
      if (secret) {
        skipped.push({ path: rel, reason: secret })
        continue
      }
      total += buf.length
      files.push({ path: rel, text, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), mtime: st.mtime.toISOString() })
    }
  }
  await walk(root, 0)
  return { exists: true, files, skipped }
}

async function readBounded(file: string, max: number): Promise<Buffer> {
  const fh = await open(file, 'r')
  try {
    const buf = Buffer.alloc(max + 1)
    let n = 0
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n)
      if (bytesRead === 0) break
      n += bytesRead
      if (n >= buf.length) break
    }
    return buf.subarray(0, Math.min(n, max))
  } finally {
    await fh.close()
  }
}

// A filter, not a guarantee: it catches the obvious (key files, `.env`-like files, well-known token
// shapes). Reasons name the pattern, never the content.
const SECRET_NAMES: [RegExp, string][] = [
  [/(^|\/)\.env(\.[^/]*)?$/i, 'secret-like name (.env)'],
  [/(^|\/)[^/]*\.env$/i, 'secret-like name (.env)'],
  [/\.(pem|key|p12|pfx|jks|keystore|asc|gpg|kdbx)$/i, 'secret-like name (key file)'],
  [/(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i, 'secret-like name (SSH key)'],
  [/(^|\/)\.(netrc|npmrc|pypirc|htpasswd)$/i, 'secret-like name (credentials file)'],
  [/(^|\/)(credentials|secrets?)(\.[a-z0-9]+)?$/i, 'secret-like name (credentials file)'],
]

const SECRET_CONTENT: [RegExp, string][] = [
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/, 'private key'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, 'API key (Anthropic)'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/, 'API key (sk-…)'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/, 'GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{50,}\b/, 'GitHub token'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, 'AWS access key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'Google API key'],
  [/\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/, 'Stripe key'],
  [/\bnpm_[A-Za-z0-9]{36}\b/, 'npm token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'JWT'],
  [/\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY)[A-Za-z0-9_]*\s*[=:]\s*["']?[^\s"']{12,}/, 'secret assignment'],
]

export function secretFileName(path: string): string | undefined {
  const name = basename(path)
  for (const [re, why] of SECRET_NAMES) if (re.test(path) || re.test(name)) return why
  return undefined
}

export function secretContent(text: string): string | undefined {
  for (const [re, why] of SECRET_CONTENT) if (re.test(text)) return why
  return undefined
}
