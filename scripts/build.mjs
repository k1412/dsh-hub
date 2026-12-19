#!/usr/bin/env node

import { cp, mkdir, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const outDir = join(root, 'dist')

await rm(outDir, { recursive: true, force: true })
await mkdir(outDir, { recursive: true })

await build({
  absWorkingDir: root,
  entryPoints: ['src/bin.ts'],
  outfile: join(outDir, 'server.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  external: ['node:*'],
})

const publicDir = join(root, 'public')
const publicStat = await stat(publicDir).catch(() => undefined)
if (publicStat?.isDirectory()) {
  await cp(publicDir, join(outDir, 'public'), { recursive: true })
}

process.stdout.write('Built dist/server.mjs and copied public/ assets\n')
