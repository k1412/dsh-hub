import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { CloudflareAccessVerifier } from '../src/auth.ts'
import { NodeRegistry, type HubRuntimeConfig } from '../src/config.ts'
import { createHubServer } from '../src/server.ts'

const realNodeUrlRaw = process.env.DSH_REAL_NODE_URL?.trim() ?? ''
const realNodeId = (process.env.DSH_REAL_NODE_ID?.trim() || 'home').toLowerCase()
const realPublicUrlRaw = process.env.DSH_REAL_PUBLIC_URL?.trim() || 'https://hub.example.com'

const issuer = 'https://example.cloudflareaccess.com'
const audience = 'hub-real-dsh-test-aud'
const originSecret = 'real-dsh-e2e-origin-secret-at-least-32-chars'

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey']

let privateKey: SigningKey
let keyResolver: ReturnType<typeof createLocalJWKSet>

const cleanups: Array<() => Promise<void>> = []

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

async function makeJwt(email = 'operator@example.com'): Promise<string> {
  const now = Math.floor(Date.now() / 1_000)
  return new SignJWT({ type: 'app', email, sub: 'real-dsh-e2e-user' })
    .setProtectedHeader({ alg: 'RS256', kid: 'real-dsh-test-key', typ: 'JWT' })
    .setIssuedAt(now)
    .setNotBefore(now - 1)
    .setExpirationTime(now + 120)
    .setIssuer(issuer)
    .setAudience(audience)
    .sign(privateKey)
}

async function sendHubHttp(
  hubUrl: URL,
  path: string,
  options: {
    method?: string
    host?: string
    headers?: Record<string, string>
    body?: string
  } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveResponse, reject) => {
    const req = http.request(
      `${hubUrl.origin}${path}`,
      {
        method: options.method ?? 'GET',
        headers: {
          ...(options.host !== undefined ? { host: options.host } : {}),
          ...options.headers,
        },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.from(chunk)))
        res.on('end', () => {
          resolveResponse({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) {
      req.end(options.body)
    } else {
      req.end()
    }
  })
}

describe.skipIf(realNodeUrlRaw.length === 0)('Real DSH 0.3.0-rc.4 E2E acceptance', () => {
  beforeAll(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true })
    privateKey = pair.privateKey
    const publicJwk = await exportJWK(pair.publicKey)
    keyResolver = createLocalJWKSet({
      keys: [{ ...publicJwk, kid: 'real-dsh-test-key', alg: 'RS256', use: 'sig' }],
    })
  })

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn !== undefined) await fn()
    }
  })

  it('proxies HTTP, browser-trust fence, WS rejection, portal probes, and offline 503 against live dsh', async () => {
    const realUpstream = new URL(realNodeUrlRaw)
    const publicUrl = new URL(realPublicUrlRaw)
    const rootHost = publicUrl.host
    const nodeHost = `${realNodeId}.${rootHost}`
    const nodeOrigin = `${publicUrl.protocol}//${nodeHost}`

    const unusedPort = await allocateUnusedPort()
    const offlineUpstream = new URL(`http://127.0.0.1:${String(unusedPort)}`)

    const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-real-e2e-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const nodesPath = join(dir, 'nodes.yaml')
    await writeFile(
      nodesPath,
      [
        'nodes:',
        `  - id: ${realNodeId}`,
        '    name: Live DSH Node',
        '    description: Real DSH 0.3.0-rc.4 verification target',
        `    upstream: ${realUpstream.origin}`,
        '  - id: offline-node',
        '    name: Offline Test Node',
        '    description: Closed loopback port',
        `    upstream: ${offlineUpstream.origin}`,
        '',
      ].join('\n'),
    )

    const runtime: HubRuntimeConfig = {
      port: 0,
      host: '127.0.0.1',
      publicUrl,
      originSecret,
      originSecretHeader: 'x-dsh-origin-secret',
      cloudflareAccess: {
        teamDomain: 'example.cloudflareaccess.com',
        audience,
        operatorEmails: ['operator@example.com'],
        keyResolver,
      },
      probeTimeoutMs: 2_500,
      probeCacheMs: 2_000,
      proxyConnectTimeoutMs: 3_000,
      proxyHeaderTimeoutMs: 5_000,
    }

    const registry = await NodeRegistry.load({ configPath: nodesPath })
    const accessVerifier = new CloudflareAccessVerifier(runtime.cloudflareAccess!)
    const hub = await createHubServer({ runtime, registry, accessVerifier })
    const hubUrl = await hub.listen()
    cleanups.push(() => hub.close())

    const validJwt = await makeJwt('operator@example.com')
    const authHeaders = {
      'x-dsh-origin-secret': originSecret,
      'cf-access-jwt-assertion': validJwt,
    }

    // 1. Perimeter origin secret & CF Access enforcement
    const noSecret = await sendHubHttp(hubUrl, '/healthz', { host: rootHost })
    expect(noSecret.status).toBe(403)

    const healthOk = await sendHubHttp(hubUrl, '/healthz', {
      host: rootHost,
      headers: { 'x-dsh-origin-secret': originSecret },
    })
    expect(healthOk.status).toBe(200)
    expect(JSON.parse(healthOk.body)).toEqual({ ok: true, mode: 'thin-hub', nodes: 2 })

    const missingJwt = await sendHubHttp(hubUrl, '/', {
      host: rootHost,
      headers: { 'x-dsh-origin-secret': originSecret, accept: 'text/html' },
    })
    expect(missingJwt.status).toBe(401)

    // 2. Root portal GET / shows online live node + offline node without leaking upstream IP/port
    const portalRes = await sendHubHttp(hubUrl, '/', {
      host: rootHost,
      headers: { ...authHeaders, accept: 'text/html' },
    })
    expect(portalRes.status).toBe(200)
    expect(portalRes.body).toContain(`${publicUrl.protocol}//${nodeHost}`)
    expect(portalRes.body).toContain('Live DSH Node')
    expect(portalRes.body).toContain('Offline Test Node')
    expect(portalRes.body).toContain('Online')
    expect(portalRes.body).toContain('Offline')
    expect(portalRes.body).not.toContain(realUpstream.hostname)
    if (realUpstream.port.length > 0) {
      expect(portalRes.body).not.toContain(realUpstream.port)
    }
    expect(portalRes.body).not.toContain('127.0.0.1')
    expect(portalRes.body).not.toContain(String(unusedPort))

    // 3. GET /api/nodes?refresh=1 reports live node online with latency and zero IP/port leaks
    const apiNodesRes = await sendHubHttp(hubUrl, '/api/nodes?refresh=1', {
      host: rootHost,
      headers: authHeaders,
    })
    expect(apiNodesRes.status).toBe(200)
    expect(apiNodesRes.body).not.toContain(realUpstream.hostname)
    if (realUpstream.port.length > 0) {
      expect(apiNodesRes.body).not.toContain(realUpstream.port)
    }
    expect(apiNodesRes.body).not.toContain('127.0.0.1')
    expect(apiNodesRes.body).not.toContain(String(unusedPort))

    const apiNodes = JSON.parse(apiNodesRes.body) as {
      nodes: Array<{ id: string; online: boolean; httpStatus?: number; latencyMs?: number }>
    }
    const liveEntry = apiNodes.nodes.find(entry => entry.id === realNodeId)
    const offlineEntry = apiNodes.nodes.find(entry => entry.id === 'offline-node')
    expect(liveEntry).toBeDefined()
    expect(liveEntry?.online).toBe(true)
    expect(liveEntry?.httpStatus).toBe(401)
    expect(typeof liveEntry?.latencyMs).toBe('number')
    expect(liveEntry?.latencyMs ?? -1).toBeGreaterThanOrEqual(0)
    expect(offlineEntry?.online).toBe(false)

    // 4. Subdomain GET / passes through real DSH 401 pairing HTML verbatim
    const dshRootRes = await sendHubHttp(hubUrl, '/', {
      host: nodeHost,
      headers: { ...authHeaders, accept: 'text/html' },
    })
    expect(dshRootRes.status).toBe(401)
    expect(dshRootRes.body).toContain('Connect to this Host')

    // 5. Subdomain GET /favicon.svg returns 200 SVG from real DSH
    const faviconRes = await sendHubHttp(hubUrl, '/favicon.svg', {
      host: nodeHost,
      headers: authHeaders,
    })
    expect(faviconRes.status).toBe(200)
    expect(faviconRes.headers['content-type']).toContain('svg')
    expect(faviconRes.body).toContain('<svg')

    // 6. Subdomain POST /pairing/request with matching Origin passes DSH --trusted-host fence (400 invalid)
    const pairingValidOrigin = await sendHubHttp(hubUrl, '/pairing/request', {
      method: 'POST',
      host: nodeHost,
      headers: {
        ...authHeaders,
        origin: nodeOrigin,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(pairingValidOrigin.status).toBe(400)
    expect(JSON.parse(pairingValidOrigin.body)).toEqual({ status: 'invalid' })

    // 7. Subdomain POST /pairing/request with mismatched Origin is rejected with 403 by DSH
    const pairingEvilOrigin = await sendHubHttp(hubUrl, '/pairing/request', {
      method: 'POST',
      host: nodeHost,
      headers: {
        ...authHeaders,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(pairingEvilOrigin.status).toBe(403)

    // 8. Subdomain WebSocket /api/remote.mux upgrade reaches real DSH and gets clean 401 rejection
    const wsStatus = await new Promise<number>((resolveStatus, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubUrl.port}/api/remote.mux`, {
        headers: {
          host: nodeHost,
          origin: nodeOrigin,
          ...authHeaders,
        },
      })
      let settled = false
      ws.once('unexpected-response', (_req, res) => {
        settled = true
        res.resume()
        resolveStatus(res.statusCode ?? 0)
      })
      ws.once('open', () => {
        settled = true
        ws.close()
        reject(new Error('Expected unauthenticated /api/remote.mux upgrade to be rejected with 401'))
      })
      ws.once('error', err => {
        if (!settled) reject(err)
      })
    })
    expect(wsStatus).toBe(401)

    // 9. Offline node subdomain GET / returns friendly self-contained 503 HTML without IP/port leaks
    const offlineHtmlRes = await sendHubHttp(hubUrl, '/', {
      host: `offline-node.${rootHost}`,
      headers: { ...authHeaders, accept: 'text/html' },
    })
    expect(offlineHtmlRes.status).toBe(503)
    expect(offlineHtmlRes.body).toContain('Node Offline')
    expect(offlineHtmlRes.body).toContain(publicUrl.origin)
    expect(offlineHtmlRes.body).not.toContain('127.0.0.1')
    expect(offlineHtmlRes.body).not.toContain(String(unusedPort))
    expect(offlineHtmlRes.body).not.toContain(realUpstream.hostname)

    // Hub remains healthy after real DSH WS rejection and offline probe
    const healthAfter = await sendHubHttp(hubUrl, '/healthz', {
      host: rootHost,
      headers: { 'x-dsh-origin-secret': originSecret },
    })
    expect(healthAfter.status).toBe(200)
  })

  it('runs the CLI entrypoint cleanly against the real DSH upstream and shuts down on SIGTERM', async () => {
    const realUpstream = new URL(realNodeUrlRaw)
    const publicUrl = new URL(realPublicUrlRaw)
    const port = await allocateUnusedPort()
    const repoRoot = resolve(import.meta.dirname, '..')
    const tsxBin = resolve(repoRoot, 'node_modules', '.bin', 'tsx')

    const child = spawn(tsxBin, ['src/bin.ts'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PORT: String(port),
        DSH_HUB_HOST: '127.0.0.1',
        DSH_HUB_PUBLIC_URL: publicUrl.origin,
        DSH_HUB_ALLOW_UNAUTHENTICATED_DEV: '1',
        DSH_HUB_ORIGIN_SECRET: originSecret,
        DSH_HUB_NODES_JSON: JSON.stringify({
          nodes: [
            {
              id: realNodeId,
              name: 'CLI Live Node',
              upstream: realUpstream.origin,
            },
          ],
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await new Promise<void>(resolveExit => child.once('exit', () => resolveExit()))
      }
    })

    let stderr = ''
    child.stderr.on('data', chunk => {
      stderr += String(chunk)
    })

    await new Promise<void>((resolveReady, reject) => {
      let stdout = ''
      const timer = setTimeout(() => {
        reject(new Error(`CLI failed to become ready within 5s. stdout=${stdout} stderr=${stderr}`))
      }, 5_000)
      child.stdout.on('data', chunk => {
        stdout += String(chunk)
        if (stdout.includes('DSH thin hub listening on')) {
          clearTimeout(timer)
          resolveReady()
        }
      })
      child.once('exit', code => {
        clearTimeout(timer)
        reject(new Error(`CLI exited early with code ${String(code)}. stderr=${stderr}`))
      })
    })

    const cliUrl = new URL(`http://127.0.0.1:${String(port)}`)
    const noSecret = await sendHubHttp(cliUrl, '/healthz', { host: `127.0.0.1:${String(port)}` })
    expect(noSecret.status).toBe(403)

    const healthOk = await sendHubHttp(cliUrl, '/healthz', {
      host: `127.0.0.1:${String(port)}`,
      headers: { 'x-dsh-origin-secret': originSecret },
    })
    expect(healthOk.status).toBe(200)
    expect(JSON.parse(healthOk.body)).toEqual({ ok: true, mode: 'thin-hub', nodes: 1 })

    const apiRes = await sendHubHttp(cliUrl, '/api/nodes?refresh=1', {
      host: publicUrl.host,
      headers: { 'x-dsh-origin-secret': originSecret },
    })
    expect(apiRes.status).toBe(200)
    const apiJson = JSON.parse(apiRes.body) as { nodes: Array<{ id: string; online: boolean; httpStatus?: number }> }
    expect(apiJson.nodes[0]).toMatchObject({ id: realNodeId, online: true, httpStatus: 401 })

    const exitCode = await new Promise<number | null>((resolveExit, reject) => {
      const timer = setTimeout(() => reject(new Error('CLI did not exit cleanly on SIGTERM')), 5_000)
      child.once('exit', code => {
        clearTimeout(timer)
        resolveExit(code)
      })
      child.kill('SIGTERM')
    })
    expect(exitCode).toBe(0)
  })
})
