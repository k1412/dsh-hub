/** Hub HTTP + WebSocket server, perimeter auth, routing, and graceful lifecycle. */

import { readFile, stat } from 'node:fs/promises'
import http from 'node:http'
import { join, resolve } from 'node:path'
import type { Duplex } from 'node:stream'
import {
  CloudflareAccessVerifier,
  HubAuthError,
  HubOriginGuard,
  type HubHumanPrincipal,
} from './auth.ts'
import type { HubRuntimeConfig, LoadedHubConfig, NodeRegistry } from './config.ts'
import {
  PORTAL_CSP,
  prefersHtmlResponse,
  renderErrorPage,
  renderPortalPage,
  sendErrorHtmlResponse,
  sendHtmlResponse,
  sendJsonResponse,
} from './pages.ts'
import { NodeProber } from './probe.ts'
import { proxyHttpRequest, proxyWebSocketUpgrade, type ProxyContext } from './proxy.ts'

export interface HubServerOptions {
  readonly config?: LoadedHubConfig | undefined
  readonly runtime?: HubRuntimeConfig | undefined
  readonly registry?: NodeRegistry | undefined
  readonly prober?: NodeProber | undefined
  readonly accessVerifier?: CloudflareAccessVerifier | undefined
  readonly originGuard?: HubOriginGuard | undefined
  readonly publicDir?: string | undefined
  readonly now?: (() => number) | undefined
  readonly onWarn?: ((message: string, error?: unknown) => void) | undefined
}

export interface HubServer {
  readonly server: http.Server
  readonly runtime: HubRuntimeConfig
  readonly registry: NodeRegistry
  readonly prober: NodeProber
  readonly listen: () => Promise<URL>
  readonly url: () => URL | undefined
  readonly close: () => Promise<void>
}

interface StaticAsset {
  readonly contentType: string
  readonly body: Buffer
}

async function resolvePublicDirectory(explicitDir?: string): Promise<string> {
  if (explicitDir !== undefined) {
    return resolve(explicitDir)
  }
  const siblingPublic = resolve(import.meta.dirname, 'public')
  const siblingStat = await stat(siblingPublic).catch(() => undefined)
  if (siblingStat?.isDirectory()) {
    return siblingPublic
  }
  return resolve(import.meta.dirname, '..', 'public')
}

async function loadStaticAssets(publicDir: string): Promise<ReadonlyMap<string, StaticAsset>> {
  const [css, js] = await Promise.all([
    readFile(join(publicDir, 'portal.css')),
    readFile(join(publicDir, 'portal.js')),
  ])
  return new Map<string, StaticAsset>([
    ['/_hub/portal.css', { contentType: 'text/css; charset=utf-8', body: css }],
    ['/_hub/portal.js', { contentType: 'text/javascript; charset=utf-8', body: js }],
  ])
}

export function normalizeHostHeader(
  rawHostHeader: string | string[] | undefined,
  protocol: string,
): string | undefined {
  if (rawHostHeader === undefined) return undefined
  const raw = Array.isArray(rawHostHeader)
    ? rawHostHeader.length === 1
      ? rawHostHeader[0]
      : undefined
    : rawHostHeader
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || /[\s/@\\?#]/.test(trimmed)) return undefined

  try {
    const parsed = new URL(`${protocol}//${trimmed}`)
    if (
      parsed.hostname.length === 0
      || parsed.username !== ''
      || parsed.password !== ''
      || parsed.pathname !== '/'
      || parsed.search !== ''
      || parsed.hash !== ''
    ) {
      return undefined
    }
    return parsed.host
  } catch {
    return undefined
  }
}

export function isLoopbackAuthority(normalizedHost: string): boolean {
  try {
    const hostname = new URL(`http://${normalizedHost}`).hostname.toLowerCase()
    return (
      hostname === 'localhost'
      || hostname === '::1'
      || hostname === '[::1]'
      || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
    )
  } catch {
    return false
  }
}

function parseRequestUrl(rawUrl: string | undefined): URL {
  const safePath = rawUrl !== undefined && rawUrl.startsWith('/') ? rawUrl : '/'
  try {
    return new URL(`http://hub.invalid${safePath}`)
  } catch {
    return new URL('http://hub.invalid/')
  }
}

function writeRawUpgradeError(
  socket: Duplex,
  statusCode: 400 | 401 | 403 | 404,
  statusText: string,
  message: string,
): void {
  if (socket.destroyed) return
  const payload = Buffer.from(message, 'utf8')
  socket.end(
    `HTTP/1.1 ${String(statusCode)} ${statusText}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${String(payload.byteLength)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n${message}`,
  )
}

/**
 * Create and wire the Tier 1 Hub HTTP & WebSocket server.
 */
export async function createHubServer(options: HubServerOptions): Promise<HubServer> {
  const runtime = options.config?.runtime ?? options.runtime
  const registry = options.config?.registry ?? options.registry
  if (runtime === undefined || registry === undefined) {
    throw new Error('createHubServer requires either config or both runtime and registry')
  }

  const originGuard =
    options.originGuard
    ?? (runtime.originSecret !== undefined
      ? new HubOriginGuard(runtime.originSecret, runtime.originSecretHeader)
      : undefined)

  const accessVerifier =
    options.accessVerifier
    ?? (runtime.cloudflareAccess !== undefined
      ? new CloudflareAccessVerifier(runtime.cloudflareAccess)
      : undefined)

  const prober =
    options.prober
    ?? new NodeProber({
      registry,
      rootHost: runtime.publicUrl.host,
      probeTimeoutMs: runtime.probeTimeoutMs,
      probeCacheMs: runtime.probeCacheMs,
      now: options.now,
    })

  const publicDir = await resolvePublicDirectory(options.publicDir)
  const staticAssets = await loadStaticAssets(publicDir)
  const activeSockets = new Set<Duplex>()
  const activeAborts = new Set<() => void>()
  const rootHost = runtime.publicUrl.host
  const rootProtocol = runtime.publicUrl.protocol
  const onWarn =
    options.onWarn
    ?? ((message: string, error?: unknown) => {
      console.warn(message, error instanceof Error ? error.message : (error ?? ''))
    })

  const proxyContext: ProxyContext = {
    rootUrl: runtime.publicUrl,
    originSecretHeader: runtime.originSecretHeader,
    connectTimeoutMs: runtime.proxyConnectTimeoutMs,
    headerTimeoutMs: runtime.proxyHeaderTimeoutMs,
    activeSockets,
    activeAborts,
  }

  const handleHttpRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    // 1. Perimeter Origin Secret (always first, including /healthz)
    if (originGuard !== undefined && !originGuard.permits(req.headers)) {
      sendJsonResponse(res, 403, { error: 'Proxy authorization required', code: 'origin_forbidden' })
      return
    }

    // 2. Host normalization
    const normalizedHost = normalizeHostHeader(req.headers.host, rootProtocol)
    if (normalizedHost === undefined) {
      sendJsonResponse(res, 400, { error: 'Missing or invalid Host header', code: 'invalid_host' })
      return
    }

    const parsedUrl = parseRequestUrl(req.url)

    // 3. Health endpoint scoped to rootHost or loopback hosts only
    if (
      (req.method === 'GET' || req.method === 'HEAD')
      && parsedUrl.pathname === '/healthz'
      && (normalizedHost === rootHost || isLoopbackAuthority(normalizedHost))
    ) {
      const nodes = await registry.getNodes()
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end()
        return
      }
      sendJsonResponse(res, 200, {
        ok: true,
        mode: 'thin-hub',
        nodes: nodes.length,
      })
      return
    }

    // 4. Cloudflare Access JWT verification on all other requests
    let principal: HubHumanPrincipal | undefined
    if (accessVerifier !== undefined) {
      try {
        principal = await accessVerifier.verifyHuman(req.headers)
      } catch (error) {
        const authCode = error instanceof HubAuthError ? error.code : 'invalid'
        const statusCode: 401 | 403 = authCode === 'forbidden' ? 403 : 401
        const title = statusCode === 403 ? 'Access Forbidden' : 'Authentication Required'
        const message =
          authCode === 'missing'
            ? 'Missing Cloudflare Access authentication assertion.'
            : authCode === 'invalid'
              ? 'Invalid or expired Cloudflare Access authentication assertion.'
              : 'Your account is not in the operator allowlist for this Hub.'

        if (prefersHtmlResponse(req, parsedUrl.pathname)) {
          sendErrorHtmlResponse(
            res,
            statusCode,
            renderErrorPage({
              statusCode,
              title,
              message,
              ...(statusCode === 403 ? { portalUrl: runtime.publicUrl.origin } : {}),
            }),
          )
          return
        }
        sendJsonResponse(res, statusCode, { error: message, code: authCode })
        return
      }
    }

    // 5. Root portal routing
    if (normalizedHost === rootHost) {
      if (req.method === 'GET' && parsedUrl.pathname === '/') {
        const nodes = await prober.probeAll()
        const html = renderPortalPage({
          rootUrl: runtime.publicUrl,
          nodes,
          operatorEmail: principal?.email,
        })
        sendHtmlResponse(res, 200, html, PORTAL_CSP)
        return
      }

      if (req.method === 'GET' && parsedUrl.pathname === '/api/nodes') {
        const refreshParam = parsedUrl.searchParams.get('refresh')
        const refresh = refreshParam === '1' || refreshParam === 'true'
        const nodes = await prober.probeAll({ refresh })
        sendJsonResponse(res, 200, {
          nodes,
          generatedAt: new Date().toISOString(),
        })
        return
      }

      if (req.method === 'GET') {
        const asset = staticAssets.get(parsedUrl.pathname)
        if (asset !== undefined) {
          res.writeHead(200, {
            'content-type': asset.contentType,
            'content-length': String(asset.body.byteLength),
            'cache-control': 'no-cache',
            'x-content-type-options': 'nosniff',
          })
          res.end(asset.body)
          return
        }
      }

      if (prefersHtmlResponse(req, parsedUrl.pathname)) {
        sendErrorHtmlResponse(
          res,
          404,
          renderErrorPage({
            statusCode: 404,
            title: 'Not Found',
            message: 'The requested page does not exist on this Hub.',
            portalUrl: runtime.publicUrl.origin,
          }),
        )
        return
      }
      sendJsonResponse(res, 404, { error: 'Not found', code: 'not_found' })
      return
    }

    // 6. Per-node subdomain reverse proxy routing
    if (normalizedHost.endsWith(`.${rootHost}`)) {
      const candidateId = normalizedHost.slice(0, -(rootHost.length + 1))
      const node = await registry.findNode(candidateId)
      if (node !== undefined) {
        proxyHttpRequest(req, res, proxyContext, { node, normalizedHost })
        return
      }

      if (prefersHtmlResponse(req, parsedUrl.pathname)) {
        sendErrorHtmlResponse(
          res,
          404,
          renderErrorPage({
            statusCode: 404,
            title: 'Unknown Node',
            message: `No node matching "${candidateId}" is configured on this Hub.`,
            portalUrl: runtime.publicUrl.origin,
          }),
        )
        return
      }
      sendJsonResponse(res, 404, { error: 'Unknown node', code: 'unknown_node' })
      return
    }

    // 7. Unrecognized host
    if (prefersHtmlResponse(req, parsedUrl.pathname)) {
      sendErrorHtmlResponse(
        res,
        404,
        renderErrorPage({
          statusCode: 404,
          title: 'Unknown Host',
          message: 'This hostname is not served by this Hub.',
          portalUrl: runtime.publicUrl.origin,
        }),
      )
      return
    }
    sendJsonResponse(res, 404, { error: 'Unknown host', code: 'unknown_host' })
  }

  const handleUpgrade = async (
    req: http.IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
  ): Promise<void> => {
    // 1. Perimeter Origin Secret
    if (originGuard !== undefined && !originGuard.permits(req.headers)) {
      writeRawUpgradeError(clientSocket, 403, 'Forbidden', 'Proxy authorization required')
      return
    }

    // 2. Host normalization
    const normalizedHost = normalizeHostHeader(req.headers.host, rootProtocol)
    if (normalizedHost === undefined) {
      writeRawUpgradeError(clientSocket, 400, 'Bad Request', 'Missing or invalid Host header')
      return
    }

    // 3. Cloudflare Access verification
    if (accessVerifier !== undefined) {
      try {
        await accessVerifier.verifyHuman(req.headers)
      } catch (error) {
        const authCode = error instanceof HubAuthError ? error.code : 'invalid'
        if (authCode === 'forbidden') {
          writeRawUpgradeError(clientSocket, 403, 'Forbidden', 'Access forbidden')
        } else {
          writeRawUpgradeError(clientSocket, 401, 'Unauthorized', 'Authentication required')
        }
        return
      }
    }

    // 4. Route only valid node subdomains for WebSocket upgrade
    if (normalizedHost.endsWith(`.${rootHost}`)) {
      const candidateId = normalizedHost.slice(0, -(rootHost.length + 1))
      const node = await registry.findNode(candidateId)
      if (node !== undefined) {
        proxyWebSocketUpgrade(req, clientSocket, head, proxyContext, { node, normalizedHost })
        return
      }
    }

    writeRawUpgradeError(clientSocket, 404, 'Not Found', 'Unknown node or upgrade target')
  }

  const onRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    handleHttpRequest(req, res).catch(error => {
      onWarn('Unhandled HTTP request error', error)
      if (!res.headersSent && !res.destroyed) {
        sendJsonResponse(res, 500, { error: 'Internal server error', code: 'internal_error' })
      } else if (!res.destroyed) {
        res.destroy()
      }
    })
  }

  const server = http.createServer(onRequest)
  server.requestTimeout = 0
  server.headersTimeout = 30_000

  server.on('checkContinue', onRequest)

  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(req, socket, head).catch(error => {
      onWarn('Unhandled WebSocket upgrade error', error)
      if (!socket.destroyed) {
        socket.destroy()
      }
    })
  })

  let boundUrl: URL | undefined
  let closePromise: Promise<void> | undefined

  const getUrl = (): URL | undefined => {
    if (boundUrl !== undefined) return boundUrl
    const addr = server.address()
    if (addr === null || typeof addr === 'string') return undefined
    const host = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address
    boundUrl = new URL(`http://${host}:${String(addr.port)}`)
    return boundUrl
  }

  return {
    server,
    runtime,
    registry,
    prober,
    url: getUrl,
    listen: async () => {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(runtime.port, runtime.host, () => {
          server.off('error', rejectListen)
          resolveListen()
        })
      })
      const listeningUrl = getUrl()
      if (listeningUrl === undefined) {
        throw new Error('Server did not report an address after listen')
      }
      return listeningUrl
    },
    close: async () => {
      if (closePromise !== undefined) return closePromise
      closePromise = (async () => {
        prober.close()
        for (const abort of [...activeAborts]) {
          try {
            abort()
          } catch {
            // Best-effort cleanup of active upstream proxy requests
          }
        }
        activeAborts.clear()
        for (const socket of activeSockets) {
          if (!socket.destroyed) {
            socket.destroy()
          }
        }
        activeSockets.clear()
        await new Promise<void>((resolveClose, rejectClose) => {
          if (!server.listening) {
            resolveClose()
            return
          }
          server.close(error => {
            if (error !== undefined && error !== null) {
              rejectClose(error)
              return
            }
            resolveClose()
          })
          server.closeIdleConnections?.()
          server.closeAllConnections?.()
        })
      })()
      return closePromise
    },
  }
}
