import http from 'node:http'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { NodeRegistry, type NodeConfig } from '../src/config.ts'
import { NodeProber, probeSingleNode } from '../src/probe.ts'

interface EphemeralServer {
  url: URL
  close: () => Promise<void>
}

const servers: EphemeralServer[] = []
const tempDirs: string[] = []

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<EphemeralServer> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Unexpected server address')
  }
  const entry: EphemeralServer = {
    url: new URL(`http://127.0.0.1:${String(address.port)}`),
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve())
      }),
  }
  servers.push(entry)
  return entry
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => s.close()))
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

describe('probeSingleNode', () => {
  it('sends expected Host header, treats <500 (including 401) as online, and falls back 405 -> GET', async () => {
    const seenRequests: Array<{ method: string | undefined; host: string | undefined }> = []
    const authServer = await startServer((req, res) => {
      seenRequests.push({ method: req.method, host: req.headers.host })
      res.writeHead(401, { 'content-type': 'text/html' })
      res.end('Pairing required')
    })

    const fallbackRequests: string[] = []
    const method405Server = await startServer((req, res) => {
      fallbackRequests.push(req.method ?? '')
      if (req.method === 'HEAD') {
        res.writeHead(405)
        res.end()
        return
      }
      res.writeHead(200)
      res.end('ok')
    })

    const err502Server = await startServer((_req, res) => {
      res.writeHead(502)
      res.end('bad gateway')
    })

    const slowServer = await startServer((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200)
          res.end('late')
        }
      }, 400)
    })

    const offlineProbeTarget = await startServer((_req, res) => {
      res.end()
    })
    const offlineUrl = offlineProbeTarget.url
    await offlineProbeTarget.close()

    const nodeHome: NodeConfig = {
      id: 'home',
      name: 'Home',
      description: 'Dev box',
      upstream: authServer.url,
      probePath: '/',
    }
    const homeStatus = await probeSingleNode(nodeHome, 'hub.example.com', 500)
    expect(homeStatus.online).toBe(true)
    expect(homeStatus.httpStatus).toBe(401)
    expect(homeStatus.description).toBe('Dev box')
    expect(seenRequests).toEqual([{ method: 'HEAD', host: 'home.hub.example.com' }])
    expect(JSON.stringify(homeStatus)).not.toContain('127.0.0.1')
    expect(JSON.stringify(homeStatus)).not.toContain(authServer.url.port)

    const fallbackStatus = await probeSingleNode(
      { id: 'fallback', name: 'Fallback', upstream: method405Server.url, probePath: '/' },
      'hub.example.com',
      500,
    )
    expect(fallbackStatus.online).toBe(true)
    expect(fallbackStatus.httpStatus).toBe(200)
    expect(fallbackRequests).toEqual(['HEAD', 'GET'])

    const http5xxStatus = await probeSingleNode(
      { id: 'broken', name: 'Broken', upstream: err502Server.url, probePath: '/' },
      'hub.example.com',
      500,
    )
    expect(http5xxStatus.online).toBe(false)
    expect(http5xxStatus.httpStatus).toBe(502)
    expect(http5xxStatus.reason).toBe('http-5xx')

    const timeoutStatus = await probeSingleNode(
      { id: 'slow', name: 'Slow', upstream: slowServer.url, probePath: '/' },
      'hub.example.com',
      50,
    )
    expect(timeoutStatus.online).toBe(false)
    expect(timeoutStatus.reason).toBe('timeout')

    const offlineStatus = await probeSingleNode(
      { id: 'down', name: 'Down', upstream: offlineUrl, probePath: '/' },
      'hub.example.com',
      500,
    )
    expect(offlineStatus.online).toBe(false)
    expect(offlineStatus.reason).toBe('offline')
    expect(JSON.stringify(offlineStatus)).not.toContain(offlineUrl.port)
  })
})

describe('NodeProber coalescing, bounded concurrency, TTL cache, and invalidation', () => {
  it('enforces bounded concurrency, coalesces in-flight probes, caches short TTL, and invalidates on reload', async () => {
    let activeCount = 0
    let maxConcurrent = 0
    let totalHits = 0

    const srv = await startServer((_req, res) => {
      totalHits += 1
      activeCount += 1
      maxConcurrent = Math.max(maxConcurrent, activeCount)
      setTimeout(() => {
        activeCount -= 1
        res.writeHead(200)
        res.end()
      }, 25)
    })

    const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-probe-test-'))
    tempDirs.push(dir)
    const yamlPath = join(dir, 'nodes.yaml')
    const nodeEntries = Array.from({ length: 6 }, (_, i) => ({
      id: `node-${String(i + 1)}`,
      name: `Node ${String(i + 1)}`,
      upstream: srv.url.origin,
    }))
    await writeFile(yamlPath, JSON.stringify({ nodes: nodeEntries }))

    let fakeNow = 1_000
    const registry = await NodeRegistry.load({
      configPath: yamlPath,
      reloadThrottleMs: 2_000,
      now: () => fakeNow,
    })

    const prober = new NodeProber({
      registry,
      rootHost: 'hub.example.com',
      probeTimeoutMs: 500,
      probeCacheMs: 2_000,
      concurrency: 2,
      now: () => fakeNow,
    })

    try {
      // 4 concurrent probeAll calls should coalesce into 1 wave of 6 requests with max concurrency 2
      const waves = await Promise.all([
        prober.probeAll(),
        prober.probeAll(),
        prober.probeAll(),
        prober.probeAll(),
      ])
      expect(totalHits).toBe(6)
      expect(maxConcurrent).toBeLessThanOrEqual(2)
      expect(waves[0]).toHaveLength(6)
      expect(waves[3]?.map(s => s.id)).toEqual(['node-1', 'node-2', 'node-3', 'node-4', 'node-5', 'node-6'])

      // Cached within TTL
      fakeNow += 500
      await prober.probeAll()
      expect(totalHits).toBe(6)

      // Refresh bypasses TTL cache
      await prober.probeAll({ refresh: true })
      expect(totalHits).toBe(12)

      // Update nodes.yaml and advance past reload throttle -> invalidates probe cache immediately
      await writeFile(
        yamlPath,
        JSON.stringify({
          nodes: [{ id: 'node-1', name: 'Node 1', upstream: srv.url.origin }],
        }),
      )
      const futureTime = new Date(Date.now() + 5_000)
      await utimes(yamlPath, futureTime, futureTime)

      fakeNow += 2_100
      const updated = await prober.probeAll()
      expect(updated.map(s => s.id)).toEqual(['node-1'])
      expect(totalHits).toBe(13)
    } finally {
      prober.close()
    }
  })
})
