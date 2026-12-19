import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { NodeRegistry, parseNodesDocument, type HubRuntimeConfig, type NodeConfig } from '../src/config.ts'
import { probeSingleNode } from '../src/probe.ts'
import { createHubServer } from '../src/server.ts'

const ORIGIN_SECRET = 'challenger-origin-secret-at-least-32-chars'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn !== undefined) await fn()
  }
})

async function allocateUnusedPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (addr === null || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate unused port')))
        return
      }
      const { port } = addr
      srv.close(err => {
        if (err !== undefined) reject(err)
        else resolvePort(port)
      })
    })
  })
}

async function startUpstream(): Promise<{
  url: URL
  close: () => Promise<void>
}> {
  const wss = new WebSocketServer({ noServer: true })
  const server = http.createServer((req, res) => {
    if (req.url === '/sse-stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      })
      res.write('data: initial\n\n')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address()
  if (addr === null || typeof addr === 'string') {
    throw new Error('Unexpected upstream server address')
  }
  const close = async (): Promise<void> => {
    await new Promise<void>(resolve => wss.close(() => resolve()))
    await new Promise<void>(resolve => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
  }
  cleanups.push(close)
  return { url: new URL(`http://127.0.0.1:${String(addr.port)}`), close }
}

describe('Gate 2 challenger regressions', () => {
  it('terminates hub.close() promptly when an active SSE stream and active WebSocket tunnel are open', async () => {
    const upstream = await startUpstream()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-challenger-sse-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const nodesPath = join(dir, 'nodes.yaml')
    await writeFile(
      nodesPath,
      `nodes:\n  - id: home\n    name: Home\n    upstream: ${upstream.url.origin}\n`,
    )

    const runtime: HubRuntimeConfig = {
      port: 0,
      host: '127.0.0.1',
      publicUrl: new URL('https://hub.example.com'),
      originSecret: ORIGIN_SECRET,
      originSecretHeader: 'x-dsh-origin-secret',
      probeTimeoutMs: 500,
      probeCacheMs: 1_000,
      proxyConnectTimeoutMs: 1_000,
      proxyHeaderTimeoutMs: 2_000,
    }
    const registry = await NodeRegistry.load({ configPath: nodesPath })
    const hub = await createHubServer({ runtime, registry })
    const hubUrl = await hub.listen()
    cleanups.push(() => hub.close())

    const ws = new WebSocket(`ws://127.0.0.1:${hubUrl.port}/api/remote.mux`, {
      headers: {
        host: 'home.hub.example.com',
        origin: 'https://home.hub.example.com',
        'x-dsh-origin-secret': ORIGIN_SECRET,
      },
    })
    cleanups.push(async () => {
      ws.terminate()
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    let sseSocket: net.Socket | undefined
    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        `${hubUrl.origin}/sse-stream`,
        {
          headers: {
            host: 'home.hub.example.com',
            'x-dsh-origin-secret': ORIGIN_SECRET,
          },
        },
        res => {
          sseSocket = res.socket
          res.once('data', () => resolve())
        },
      )
      req.on('error', () => {})
      setTimeout(() => reject(new Error('SSE stream failed to open')), 1_500)
    })
    cleanups.push(async () => {
      sseSocket?.destroy()
    })

    const closeOutcome = await Promise.race([
      hub.close().then(() => 'closed'),
      new Promise<string>(resolve => setTimeout(() => resolve('timed_out'), 1_000)),
    ])
    expect(closeOutcome).toBe('closed')
  })

  it('does not emit protocol-relative open-redirect Retry href on 503 offline pages for //evil.com or /\\evil.com', async () => {
    const deadPort = await allocateUnusedPort()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-challenger-redirect-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const nodesPath = join(dir, 'nodes.yaml')
    await writeFile(
      nodesPath,
      `nodes:\n  - id: offline\n    name: Offline\n    upstream: http://127.0.0.1:${String(deadPort)}\n`,
    )

    const runtime: HubRuntimeConfig = {
      port: 0,
      host: '127.0.0.1',
      publicUrl: new URL('https://hub.example.com'),
      originSecret: ORIGIN_SECRET,
      originSecretHeader: 'x-dsh-origin-secret',
      probeTimeoutMs: 500,
      probeCacheMs: 1_000,
      proxyConnectTimeoutMs: 1_000,
      proxyHeaderTimeoutMs: 2_000,
    }
    const registry = await NodeRegistry.load({ configPath: nodesPath })
    const hub = await createHubServer({ runtime, registry })
    const hubUrl = await hub.listen()
    cleanups.push(() => hub.close())

    for (const craftedPath of ['//evil.com/phish', '/\\evil.com/phish']) {
      const rawResponse = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(Number(hubUrl.port), '127.0.0.1', () => {
          sock.write(
            `GET ${craftedPath} HTTP/1.1\r\nHost: offline.hub.example.com\r\nAccept: text/html\r\nX-DSH-Origin-Secret: ${ORIGIN_SECRET}\r\nConnection: close\r\n\r\n`,
          )
        })
        const chunks: Buffer[] = []
        sock.on('data', c => chunks.push(c))
        sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        sock.on('error', reject)
      })

      expect(rawResponse).toContain('HTTP/1.1 503 Service Unavailable')
      const retryMatch = rawResponse.match(/href="([^"]+)"[^>]*>Retry</)
      expect(retryMatch).not.toBeNull()
      const retryHref = retryMatch?.[1] ?? ''
      expect(retryHref.startsWith('//')).toBe(false)
      expect(retryHref.startsWith('/\\')).toBe(false)
    }
  })

  it('prevents authority-override SSRF via probePath beginning with // or /\\', async () => {
    let victimHit = false
    const victim = http.createServer((_req, res) => {
      victimHit = true
      res.writeHead(200)
      res.end('victim')
    })
    await new Promise<void>((resolve, reject) => {
      victim.once('error', reject)
      victim.listen(0, '127.0.0.1', () => {
        victim.off('error', reject)
        resolve()
      })
    })
    const victimAddr = victim.address()
    if (victimAddr === null || typeof victimAddr === 'string') {
      throw new Error('Unexpected victim address')
    }
    cleanups.push(
      () =>
        new Promise<void>(resolve => {
          victim.closeAllConnections?.()
          victim.close(() => resolve())
        }),
    )

    const closedPort = await allocateUnusedPort()

    expect(() =>
      parseNodesDocument(
        `nodes:\n  - id: home\n    name: Home\n    upstream: http://127.0.0.1:${String(closedPort)}\n    probePath: "//127.0.0.1:${String(victimAddr.port)}/ssrf"\n`,
        'yaml',
      ),
    ).toThrow(/probePath/)

    expect(() =>
      parseNodesDocument(
        `nodes:\n  - id: home\n    name: Home\n    upstream: http://127.0.0.1:${String(closedPort)}\n    probePath: "/\\\\127.0.0.1:${String(victimAddr.port)}/ssrf"\n`,
        'yaml',
      ),
    ).toThrow(/probePath/)

    const directBypassNode: NodeConfig = {
      id: 'home',
      name: 'Home',
      upstream: new URL(`http://127.0.0.1:${String(closedPort)}`),
      probePath: `//127.0.0.1:${String(victimAddr.port)}/ssrf`,
    }
    const probeStatus = await probeSingleNode(directBypassNode, 'hub.example.com', 500)
    expect(victimHit).toBe(false)
    expect(probeStatus.online).toBe(false)
  })
})
