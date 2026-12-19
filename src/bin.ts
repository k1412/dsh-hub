#!/usr/bin/env node

/** CLI and container entrypoint for @k1412/dsh-hub. */

import { loadHubConfig } from './config.ts'
import { createHubServer } from './server.ts'

async function main(): Promise<void> {
  const config = await loadHubConfig()
  const hub = await createHubServer({ config })
  const listenUrl = await hub.listen()
  const nodeCount = hub.registry.peekNodes().length

  process.stdout.write(
    `DSH thin hub listening on ${listenUrl.origin} (public ${config.runtime.publicUrl.origin}, ${String(nodeCount)} nodes)\n`,
  )

  let shuttingDown = false
  const shutdown = (signal: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    process.stdout.write(`Received ${signal}, shutting down...\n`)
    hub
      .close()
      .then(() => {
        process.exit(0)
      })
      .catch((error: unknown) => {
        console.error('Error during shutdown:', error)
        process.exit(1)
      })
  }

  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((error: unknown) => {
  console.error('Failed to start DSH thin hub:', error instanceof Error ? error.message : error)
  process.exit(1)
})
