#!/usr/bin/env node

/** Enforce single-package Tier 1 repository layout without legacy heavy packages. */

import { spawnSync } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

const forbiddenPaths = [
  'packages',
  'packages/hub',
  'apps',
  'apps/hub-web',
  'third_party',
  'patches',
  'deploy/hub',
  'deploy/node',
  'deploy/tailcat',
  'deploy/gateway',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'tsconfig.base.client.json',
]

for (const relative of forbiddenPaths) {
  const info = await stat(resolve(root, relative)).catch(() => undefined)
  if (info !== undefined) {
    throw new Error(`Legacy heavy path is forbidden in Tier 1 single-package layout: ${relative}`)
  }
}

const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
if ('workspaces' in pkg) {
  throw new Error('package.json must not define workspaces in single-package Tier 1 layout')
}

const forbiddenDeps = [
  'better-sqlite3',
  'node-pty',
  'tailcat',
  'playwright',
  'jsdom',
  'react',
  'react-dom',
  'zod',
]
for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
  const deps = pkg[section]
  if (deps === undefined || deps === null || typeof deps !== 'object') continue
  for (const name of Object.keys(deps)) {
    if (
      forbiddenDeps.includes(name)
      || name.startsWith('@k1412/dsh-gateway-')
      || name.startsWith('@k1412/dsh-hub-')
    ) {
      throw new Error(`Forbidden legacy dependency "${name}" found in package.json (${section})`)
    }
  }
}

const gitLs = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', shell: false })
if (gitLs.error !== undefined) throw gitLs.error
if (gitLs.status !== 0) throw new Error(gitLs.stderr)

const gitDeleted = spawnSync('git', ['ls-files', '-d', '-z'], { cwd: root, encoding: 'utf8', shell: false })
if (gitDeleted.error !== undefined) throw gitDeleted.error
if (gitDeleted.status !== 0) throw new Error(gitDeleted.stderr)

const deletedSet = new Set(gitDeleted.stdout.split('\0').filter(Boolean))
const activeTrackedFiles = gitLs.stdout.split('\0').filter(file => file.length > 0 && !deletedSet.has(file))
const forbiddenPrefixes = [
  'packages/',
  'apps/',
  'third_party/',
  'patches/',
  'deploy/hub/',
  'deploy/node/',
  'deploy/tailcat/',
  'deploy/gateway/',
]
for (const file of activeTrackedFiles) {
  if (forbiddenPrefixes.some(prefix => file.startsWith(prefix))) {
    throw new Error(`Legacy file must be removed: ${file}`)
  }
}

async function listTsFiles(dir) {
  const info = await stat(dir).catch(() => undefined)
  if (!info?.isDirectory()) return []
  const entries = await readdir(dir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await listTsFiles(full))
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

const forbiddenImportPattern = /\b(?:better-sqlite3|node-pty|tailcat)\b|packages\/hub|apps\/hub-web/u
for (const dir of ['src', 'tests']) {
  for (const file of await listTsFiles(resolve(root, dir))) {
    const content = await readFile(file, 'utf8')
    if (forbiddenImportPattern.test(content)) {
      throw new Error(`Forbidden legacy dependency or path reference in ${file.slice(root.length + 1)}`)
    }
  }
}

process.stdout.write(`Tier 1 repository boundary verified (${String(activeTrackedFiles.length)} active tracked files)\n`)
