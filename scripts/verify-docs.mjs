#!/usr/bin/env node

/** Public documentation, local link, bilingual README, and privacy hygiene gate. */

import { spawnSync } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

const tailscaleCgnatIp = /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(\d{1,3})\.(\d{1,3})\b/gu

const privateDomainPattern = new RegExp(['\\b(?:[a-z0-9-]+\\.)*k14', '12\\.top\\b'].join(''), 'iu')
const privateHostLabelPattern = new RegExp(['\\b(?:mac-neo|nas-work|', 'wu', 'yang-home)\\b'].join(''), 'iu')
const homeUserPathPattern = /\/home\/(?!(?:user|node|runner|ubuntu)\b)[a-z_][a-z0-9_-]{1,31}/iu
const personalEmailPattern = /\b[a-z0-9._%+-]+@(?:gmail|qq|163|126|icloud|outlook|hotmail|yahoo|proton)\.[a-z]{2,}\b/iu

const credentialPatterns = [
  /CF-Access-Client-Secret\s*:\s*(?!<|\$\{)[A-Za-z0-9_.-]{16,}/iu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /DSH_HUB_ORIGIN_SECRET\s*[:=]\s*['"]?(?!replace-with|your-|example|<|\$\{)[A-Za-z0-9_+/=-]{32,}/u,
  /DSH_HUB_ENROLLMENT_CODE\s*[:=]\s*['"]?[A-Za-z0-9_-]{20,}/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,
]

function findNonExampleTailscaleIps(content) {
  const matches = []
  tailscaleCgnatIp.lastIndex = 0
  for (const match of content.matchAll(tailscaleCgnatIp)) {
    const second = Number(match[1])
    const third = Number(match[2])
    const fourth = Number(match[3])
    if (third > 255 || fourth > 255) continue
    if (second === 64 && third === 0) continue
    matches.push(match[0])
  }
  return matches
}

function checkPrivacy(relativePath, content) {
  const ips = findNonExampleTailscaleIps(content)
  if (ips.length > 0) {
    throw new Error(`Non-example Tailscale IP(s) [${ips.join(', ')}] found in ${relativePath}`)
  }
  for (const pattern of [privateDomainPattern, privateHostLabelPattern, homeUserPathPattern, personalEmailPattern, ...credentialPatterns]) {
    pattern.lastIndex = 0
    if (pattern.test(content)) {
      throw new Error(`Private deployment or credential pattern matched (${String(pattern)}) in ${relativePath}`)
    }
  }
}

async function filesUnder(directory) {
  const info = await stat(directory).catch(() => undefined)
  if (!info?.isDirectory()) return []
  const result = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) result.push(...await filesUnder(path))
    else result.push(path)
  }
  return result
}

const gitLs = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', shell: false })
if (gitLs.error !== undefined) throw gitLs.error
if (gitLs.status !== 0) throw new Error(gitLs.stderr)

const trackedSet = new Set(gitLs.stdout.split('\0').filter(Boolean))
const candidatePaths = new Set()

for (const file of trackedSet) {
  if (/^README[^/]*\.md$/u.test(file) || (file.startsWith('docs/') && extname(file) === '.md') || file.startsWith('deploy/')) {
    candidatePaths.add(resolve(root, file))
  }
}

for (const entry of await readdir(root, { withFileTypes: true })) {
  if (entry.isFile() && /^README[^/]*\.md$/u.test(entry.name)) {
    candidatePaths.add(resolve(root, entry.name))
  }
}
for (const file of await filesUnder(resolve(root, 'docs'))) {
  if (extname(file) === '.md') candidatePaths.add(file)
}
for (const file of await filesUnder(resolve(root, 'deploy'))) {
  candidatePaths.add(file)
}

const markdownFiles = []
let scannedFiles = 0

for (const fullPath of [...candidatePaths].sort()) {
  const info = await stat(fullPath).catch(() => undefined)
  if (!info?.isFile()) continue
  const relative = fullPath.slice(root.length + 1)
  const content = await readFile(fullPath, 'utf8')
  checkPrivacy(relative, content)
  scannedFiles += 1
  if (extname(fullPath) === '.md') {
    markdownFiles.push({ fullPath, relative, content })
  }
}

for (const { fullPath, relative, content } of markdownFiles) {
  for (const match of content.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/gu)) {
    let target = match[1]?.trim()
    if (target === undefined || /^(?:https?:|mailto:|#)/u.test(target)) continue
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1)
    target = target.split('#', 1)[0] ?? ''
    if (target === '') continue
    const targetInfo = await stat(resolve(dirname(fullPath), target)).catch(() => undefined)
    if (targetInfo === undefined) {
      throw new Error(`Broken local link "${target}" in ${relative}`)
    }
  }
}

const readmeZh = await readFile(resolve(root, 'README.md'), 'utf8')
const readmeEn = await readFile(resolve(root, 'README.en.md'), 'utf8')
if (!/[\u3400-\u9fff]/u.test(readmeZh) || !readmeZh.includes('## 快速开始')) {
  throw new Error('README.md must remain the Chinese-first project home with "## 快速开始"')
}
if (readmeEn.trim().length === 0) {
  throw new Error('README.en.md must be non-empty')
}

process.stdout.write(`Docs and deploy privacy verified (${String(scannedFiles)} files scanned, ${String(markdownFiles.length)} Markdown files)\n`)
