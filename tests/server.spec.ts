import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { CloudflareAccessVerifier } from '../src/auth.ts'
import { NodeRegistry, type HubRuntimeConfig } from '../src/config.ts'
import { createHubServer, type HubServer } from '../src/server.ts'

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey']

const issuer = 'https://example.cloudflareaccess.com'
const audience = 'hub-test-aud'
const originSecret = 'super-secret-origin-key-at-least-32-chars'
let keyResolver: ReturnType<typeof createLocalJWKSet>
let privateKey: SigningKey

const cleanups: Array<() => Promise<void>> = []

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true })
  privateKey = pair.privateKey
  const publicJwk = await exportJWK(pair.publicKey)
  keyResolver = createLocalJWKSet({ keys: [{ ...publicJwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] })
})

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn !== undefined) await fn()
  }
})

async function makeJwt(email = 'operator@example.com'): Promise<string> {
  const now = Math.floor(Date.now() / 1_000)
  return new SignJWT({ type: 'app', email, sub: 'user-1' })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })
    .setIssuedAt(now)
    .setNotBefore(now - 1)
    .setExpirationTime(now + 120)
    .setIssuer(issuer)
    .setAudience(audience)
    .sign(privateKey)
}

async function startUpstreamNode(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: URL; wss: WebSocketServer; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ noServer: true })
  const srv = http.createServer(handler)
  srv.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', data => ws.send(`ws:${data.toString()}`))
    })
  })
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      srv.off('error', reject)
      resolve()
    })
  })
  const addr = srv.address()
  if (addr === null || typeof addr === 'string') throw new Error('Unexpected address')
  const close = async (): Promise<void> => {
    await new Promise<void>(resolve => wss.close(() => resolve()))
    await new Promise<void>(resolve => {
      srv.closeAllConnections?.()
      srv.close(() => resolve())
    })
  }
  cleanups.push(close)
  return { url: new URL(`http://127.0.0.1:${String(addr.port)}`), wss, close }
}

async function sendHubHttp(
  hubUrl: URL,
  path: string,
  options: {
    method?: string
    host?: string
    headers?: Record<string, string>
  } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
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
        res.on('data', c => chunks.push(Buffer.from(c)))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

async function createTestHub(options: {
  nodesConfigPath: string
  now?: () => number
}): Promise<{ hub: HubServer; url: URL }> {
  const runtime: HubRuntimeConfig = {
    port: 0,
    host: '127.0.0.1',
    publicUrl: new URL('https://hub.example.com'),
    originSecret,
    originSecretHeader: 'x-dsh-origin-secret',
    cloudflareAccess: {
      teamDomain: 'example.cloudflareaccess.com',
      audience,
      operatorEmails: ['operator@example.com'],
      keyResolver,
    },
    probeTimeoutMs: 500,
    probeCacheMs: 2_000,
    proxyConnectTimeoutMs: 1_000,
    proxyHeaderTimeoutMs: 2_000,
  }
  const registry = await NodeRegistry.load({
    configPath: options.nodesConfigPath,
    reloadThrottleMs: 2_000,
    now: options.now,
  })
  const accessVerifier = new CloudflareAccessVerifier(runtime.cloudflareAccess!)
  const hub = await createHubServer({
    runtime,
    registry,
    accessVerifier,
    now: options.now,
  })
  const url = await hub.listen()
  cleanups.push(() => hub.close())
  return { hub, url }
}

describe('Hub server integration', () => {
  it('enforces origin secret on /healthz, scopes /healthz to root/loopback only, and checks CF Access JWT', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-server-test-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const nodesPath = join(dir, 'nodes.yaml')

    const homeUpstream = await startUpstreamNode((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('upstream-healthz')
        return
      }
      res.writeHead(401, { 'content-type': 'text/html' })
      res.end('DSH Pairing')
    })

    await writeFile(
      nodesPath,
      `
nodes:
  - id: home
    name: Home Workstation
    description: Primary dev machine
    upstream: ${homeUpstream.url.origin}
`,
    )

    const { url: hubUrl } = await createTestHub({ nodesConfigPath: nodesPath })
    const validJwt = await makeJwt('operator@example.com')
    const forbiddenJwt = await makeJwt('intruder@example.com')

    // 1. /healthz requires origin secret
    const healthNoSecret = await sendHubHttp(hubUrl, '/healthz', { host: '127.0.0.1' })
    expect(healthNoSecret.status).toBe(403)

    // 2. /healthz succeeds with origin secret on loopback or rootHost without CF JWT
    const healthLoopback = await sendHubHttp(hubUrl, '/healthz', {
      host: `127.0.0.1:${hubUrl.port}`,
      headers: { 'x-dsh-origin-secret': originSecret },
    })
    expect(healthLoopback.status).toBe(200)
    expect(JSON.parse(healthLoopback.body)).toEqual({ ok: true, mode: 'thin-hub', nodes: 1 })

    const healthRoot = await sendHubHttp(hubUrl, '/healthz', {
      host: 'hub.example.com:443',
      headers: { 'x-dsh-origin-secret': originSecret },
    })
    expect(healthRoot.status).toBe(200)

    // 3. {node}.hub.example.com/healthz proxies to upstream rather than hitting Hub /healthz
    const healthSubdomain = await sendHubHttp(hubUrl, '/healthz', {
      host: 'home.hub.example.com',
      headers: {
        'x-dsh-origin-secret': originSecret,
        'cf-access-jwt-assertion': validJwt,
      },
    })
    expect(healthSubdomain.status).toBe(200)
    expect(healthSubdomain.body).toBe('upstream-healthz')

    // 4. CF Access 401/403 (HTML vs JSON)
    const missingJwtHtml = await sendHubHttp(hubUrl, '/', {
      host: 'hub.example.com',
      headers: { 'x-dsh-origin-secret': originSecret, accept: 'text/html' },
    })
    expect(missingJwtHtml.status).toBe(401)
    expect(missingJwtHtml.headers['content-security-policy']).toContain("style-src 'unsafe-inline'")
    expect(missingJwtHtml.body).toContain('Authentication Required')

    const forbiddenJson = await sendHubHttp(hubUrl, '/api/nodes', {
      host: 'hub.example.com',
      headers: {
        'x-dsh-origin-secret': originSecret,
        'cf-access-jwt-assertion': forbiddenJwt,
      },
    })
    expect(forbiddenJson.status).toBe(403)

    // 5. Missing/malformed Host returns 400
    const badHost = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(Number(hubUrl.port), '127.0.0.1', () => {
        sock.write(`GET / HTTP/1.1\r\nHost: bad host/path\r\nx-dsh-origin-secret: ${originSecret}\r\nConnection: close\r\n\r\n`)
      })
      const chunks: Buffer[] = []
      sock.on('data', c => chunks.push(c))
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      sock.on('error', reject)
    })
    expect(badHost).toContain('400 Bad Request')
  })

  it('serves strict-CSP portal HTML, external CSS/JS, /api/nodes, unknown 404, hot-reload cache invalidation, and zero IP leaks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-portal-test-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const nodesPath = join(dir, 'nodes.yaml')

    const node1 = await startUpstreamNode((_req, res) => {
      res.writeHead(401, { 'content-type': 'text/html' })
      res.end('Pairing')
    })
    const node2 = await startUpstreamNode((_req, res) => {
      res.writeHead(200)
      res.end('OK')
    })

    await writeFile(
      nodesPath,
      `
nodes:
  - id: home
    name: Home <Station>
    description: Local desk
    upstream: ${node1.url.origin}
`,
    )

    let fakeNow = 50_000
    const { url: hubUrl } = await createTestHub({
      nodesConfigPath: nodesPath,
      now: () => fakeNow,
    })
    const jwt = await makeJwt()
    const authHeaders = {
      'x-dsh-origin-secret': originSecret,
      'cf-access-jwt-assertion': jwt,
    }

    // Root portal with normalized :443 host
    const portalRes = await sendHubHttp(hubUrl, '/', {
      host: 'HUB.EXAMPLE.COM:443',
      headers: { ...authHeaders, accept: 'text/html' },
    })
    expect(portalRes.status).toBe(200)
    expect(portalRes.headers['content-security-policy']).toBe(
      "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    )
    expect(portalRes.headers['cache-control']).toBe('no-store')
    expect(portalRes.body).toContain('href="/_hub/portal.css"')
    expect(portalRes.body).toContain('src="/_hub/portal.js"')
    expect(portalRes.body).not.toContain('<script>')
    expect(portalRes.body).not.toContain('<style>')
    expect(portalRes.body).toContain('https://home.hub.example.com')
    expect(portalRes.body).toContain('Home &lt;Station&gt;')
    expect(portalRes.body).not.toContain('127.0.0.1')
    expect(portalRes.body).not.toContain(node1.url.port)

    // External CSS/JS assets
    const cssRes = await sendHubHttp(hubUrl, '/_hub/portal.css', {
      host: 'hub.example.com',
      headers: authHeaders,
    })
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers['content-type']).toContain('text/css')
    expect(cssRes.headers['x-content-type-options']).toBe('nosniff')

    const jsRes = await sendHubHttp(hubUrl, '/_hub/portal.js', {
      host: 'hub.example.com',
      headers: authHeaders,
    })
    expect(jsRes.status).toBe(200)
    expect(jsRes.headers['content-type']).toContain('text/javascript')

    // /api/nodes does not leak upstream IP/port
    const apiRes = await sendHubHttp(hubUrl, '/api/nodes?refresh=1', {
      host: 'hub.example.com',
      headers: authHeaders,
    })
    expect(apiRes.status).toBe(200)
    expect(apiRes.body).not.toContain('127.0.0.1')
    expect(apiRes.body).not.toContain(node1.url.port)
    const apiJson = JSON.parse(apiRes.body) as { nodes: Array<{ id: string; online: boolean; httpStatus: number }> }
    expect(apiJson.nodes).toHaveLength(1)
    expect(apiJson.nodes[0]).toMatchObject({ id: 'home', online: true, httpStatus: 401 })

    // Unknown node 404 HTML
    const unknownRes = await sendHubHttp(hubUrl, '/', {
      host: 'missing.hub.example.com',
      headers: { ...authHeaders, accept: 'text/html' },
    })
    expect(unknownRes.status).toBe(404)
    expect(unknownRes.body).toContain('Unknown Node')
    expect(unknownRes.body).toContain('https://hub.example.com')
    expect(unknownRes.body).not.toContain('127.0.0.1')

    // Hot-reload updates nodes and immediately invalidates probe cache
    await writeFile(
      nodesPath,
      `
nodes:
  - id: home
    name: Home
    upstream: ${node1.url.origin}
  - id: office
    name: Office
    upstream: ${node2.url.origin}
`,
    )
    const future = new Date(Date.now() + 5_000)
    await utimes(nodesPath, future, future)
    fakeNow += 2_100

    const reloadedApi = await sendHubHttp(hubUrl, '/api/nodes', {
      host: 'hub.example.com',
      headers: authHeaders,
    })
    const reloadedJson = JSON.parse(reloadedApi.body) as { nodes: Array<{ id: string; online: boolean }> }
    expect(reloadedJson.nodes.map(n => n.id)).toEqual(['home', 'office'])

    // WS upgrade through full server checks origin secret & CF JWT
    const wsFail = new WebSocket(`ws://127.0.0.1:${hubUrl.port}/api/remote.mux`, {
      headers: { host: 'office.hub.example.com' },
    })
    await expect(
      new Promise((_, reject) => {
        wsFail.on('unexpected-response', (_req, res) => reject(new Error(`status:${String(res.statusCode)}`)))
        wsFail.on('error', reject)
      }),
    ).rejects.toThrow(/403/)

    const wsOk = new WebSocket(`ws://127.0.0.1:${hubUrl.port}/api/remote.mux`, {
      headers: { host: 'office.hub.example.com', ...authHeaders },
    })
    const wsReply = await new Promise<string>((resolve, reject) => {
      wsOk.on('error', reject)
      wsOk.on('open', () => wsOk.send('hello'))
      wsOk.on('message', d => resolve(d.toString()))
    })
    expect(wsReply).toBe('ws:hello')
    wsOk.close()
  })

  it('renders empty state gracefully when nodes: []', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-empty-test-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const nodesPath = join(dir, 'nodes.yaml')
    await writeFile(nodesPath, 'nodes: []\n')

    const { url: hubUrl } = await createTestHub({ nodesConfigPath: nodesPath })
    const jwt = await makeJwt()
    const portalRes = await sendHubHttp(hubUrl, '/', {
      host: 'hub.example.com',
      headers: {
        'x-dsh-origin-secret': originSecret,
        'cf-access-jwt-assertion': jwt,
        accept: 'text/html',
      },
    })
    expect(portalRes.status).toBe(200)
    expect(portalRes.body).toContain('No nodes configured')
  })
})
