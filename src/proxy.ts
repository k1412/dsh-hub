/** Streaming HTTP reverse proxy and raw WebSocket upgrade proxy. */

import http from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import { stripHubSessionCookies } from './auth.ts'
import type { NodeConfig } from './config.ts'
import {
  prefersHtmlResponse,
  renderErrorPage,
  sendErrorHtmlResponse,
  sendJsonResponse,
} from './pages.ts'

const STATIC_HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const BASE_PERIMETER_HEADERS = new Set([
  'x-dsh-origin-secret',
  'cf-access-jwt-assertion',
  'cf-access-authenticated-user-email',
  'cf-connecting-ip',
  'cf-ray',
  'cf-visitor',
  'cf-ipcountry',
])

export interface ProxyContext {
  readonly rootUrl: URL
  readonly originSecretHeader: string
  readonly connectTimeoutMs: number
  readonly headerTimeoutMs: number
  readonly activeSockets: Set<Duplex>
  readonly activeAborts?: Set<() => void> | undefined
}

export interface ProxyTarget {
  readonly node: NodeConfig
  readonly normalizedHost: string
}

function collectConnectionTokens(headers: http.IncomingHttpHeaders): Set<string> {
  const tokens = new Set<string>()
  const raw = headers.connection
  if (raw === undefined) return tokens
  const values = Array.isArray(raw) ? raw : [raw]
  for (const value of values) {
    for (const part of value.split(',')) {
      const token = part.trim().toLowerCase()
      if (token.length > 0) tokens.add(token)
    }
  }
  return tokens
}

function shouldStripPerimeterHeader(lowerName: string, originSecretHeader: string): boolean {
  return lowerName === originSecretHeader.toLowerCase() || BASE_PERIMETER_HEADERS.has(lowerName)
}

function appendForwardedFor(
  existing: string | string[] | undefined,
  remoteAddress: string | undefined,
): string | undefined {
  const parts: string[] = []
  if (existing !== undefined) {
    const rawList = Array.isArray(existing) ? existing : [existing]
    for (const entry of rawList) {
      const trimmed = entry.trim()
      if (trimmed.length > 0) parts.push(trimmed)
    }
  }
  if (remoteAddress !== undefined && remoteAddress.trim().length > 0) {
    parts.push(remoteAddress.trim())
  }
  return parts.length > 0 ? parts.join(', ') : undefined
}

export function buildUpstreamHttpHeaders(
  reqHeaders: http.IncomingHttpHeaders,
  options: {
    normalizedHost: string
    rootProtocol: string
    originSecretHeader: string
    remoteAddress: string | undefined
  },
): http.OutgoingHttpHeaders {
  const connectionTokens = collectConnectionTokens(reqHeaders)
  const out: http.OutgoingHttpHeaders = {}

  for (const [rawKey, value] of Object.entries(reqHeaders)) {
    if (value === undefined) continue
    const lower = rawKey.toLowerCase()
    if (shouldStripPerimeterHeader(lower, options.originSecretHeader)) continue
    if (STATIC_HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue
    if (lower === 'host') continue
    if (lower === 'cookie') {
      const cleanedCookie = stripHubSessionCookies(value)
      if (cleanedCookie !== undefined) {
        out.cookie = cleanedCookie
      }
      continue
    }
    out[lower] = value
  }

  out.host = options.normalizedHost
  out['x-forwarded-proto'] = options.rootProtocol.slice(0, -1)
  out['x-forwarded-host'] = options.normalizedHost
  const xff = appendForwardedFor(reqHeaders['x-forwarded-for'], options.remoteAddress)
  if (xff !== undefined) {
    out['x-forwarded-for'] = xff
  }

  return out
}

export function buildUpstreamUpgradeHeaders(
  reqHeaders: http.IncomingHttpHeaders,
  options: {
    normalizedHost: string
    rootProtocol: string
    originSecretHeader: string
    remoteAddress: string | undefined
  },
): http.OutgoingHttpHeaders {
  const connectionTokens = collectConnectionTokens(reqHeaders)
  const out: http.OutgoingHttpHeaders = {}

  for (const [rawKey, value] of Object.entries(reqHeaders)) {
    if (value === undefined) continue
    const lower = rawKey.toLowerCase()
    if (shouldStripPerimeterHeader(lower, options.originSecretHeader)) continue
    if (lower === 'host' || lower === 'connection' || lower === 'upgrade') continue
    if (STATIC_HOP_BY_HOP_HEADERS.has(lower) && !lower.startsWith('sec-websocket-')) continue
    if (connectionTokens.has(lower) && lower !== 'upgrade' && !lower.startsWith('sec-websocket-')) {
      continue
    }
    if (lower === 'cookie') {
      const cleanedCookie = stripHubSessionCookies(value)
      if (cleanedCookie !== undefined) {
        out.cookie = cleanedCookie
      }
      continue
    }
    out[lower] = value
  }

  out.host = options.normalizedHost
  out.connection = 'Upgrade'
  const upgradeHeader = reqHeaders.upgrade
  out.upgrade = Array.isArray(upgradeHeader) ? (upgradeHeader[0] ?? 'websocket') : (upgradeHeader ?? 'websocket')
  out['x-forwarded-proto'] = options.rootProtocol.slice(0, -1)
  out['x-forwarded-host'] = options.normalizedHost
  const xff = appendForwardedFor(reqHeaders['x-forwarded-for'], options.remoteAddress)
  if (xff !== undefined) {
    out['x-forwarded-for'] = xff
  }

  return out
}

export function normalizeSetCookieEntries(
  setCookie: string | string[] | undefined,
  isHttps: boolean,
): string[] | undefined {
  if (setCookie === undefined) return undefined
  const entries = Array.isArray(setCookie) ? setCookie : [setCookie]
  if (entries.length === 0) return undefined
  if (!isHttps) return [...entries]
  return entries.map(entry =>
    /(?:^|;)\s*secure\s*(?:;|$)/i.test(entry) ? entry : `${entry}; Secure`,
  )
}

export function buildDownstreamResponseHeaders(
  upstreamHeaders: http.IncomingHttpHeaders,
  isHttps: boolean,
): http.OutgoingHttpHeaders {
  const connectionTokens = collectConnectionTokens(upstreamHeaders)
  const out: http.OutgoingHttpHeaders = {}

  for (const [rawKey, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue
    const lower = rawKey.toLowerCase()
    if (lower === 'set-cookie') continue
    if (STATIC_HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue
    out[lower] = value
  }

  const normalizedCookies = normalizeSetCookieEntries(upstreamHeaders['set-cookie'], isHttps)
  if (normalizedCookies !== undefined) {
    out['set-cookie'] = normalizedCookies
  }

  return out
}

function attachUpstreamTimers(
  proxyReq: http.ClientRequest,
  connectTimeoutMs: number,
  headerTimeoutMs: number,
): () => void {
  let cleared = false
  let connectTimer: ReturnType<typeof setTimeout> | undefined
  let headerTimer: ReturnType<typeof setTimeout> | undefined

  const clearTimers = (): void => {
    if (cleared) return
    cleared = true
    if (connectTimer !== undefined) {
      clearTimeout(connectTimer)
      connectTimer = undefined
    }
    if (headerTimer !== undefined) {
      clearTimeout(headerTimer)
      headerTimer = undefined
    }
  }

  connectTimer = setTimeout(() => {
    if (!cleared) {
      const err = new Error('Upstream connect timeout') as NodeJS.ErrnoException
      err.code = 'ETIMEDOUT'
      proxyReq.destroy(err)
    }
  }, connectTimeoutMs)

  headerTimer = setTimeout(() => {
    if (!cleared) {
      const err = new Error('Upstream header timeout') as NodeJS.ErrnoException
      err.code = 'ETIMEDOUT'
      proxyReq.destroy(err)
    }
  }, headerTimeoutMs)

  proxyReq.once('socket', socket => {
    if (!socket.connecting) {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer)
        connectTimer = undefined
      }
      return
    }
    socket.once('connect', () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer)
        connectTimer = undefined
      }
    })
  })

  return clearTimers
}

function safeOriginPath(rawUrl: string | undefined): string {
  if (rawUrl === undefined || rawUrl.length === 0) return '/'
  if (rawUrl.startsWith('/')) return rawUrl
  try {
    const parsed = new URL(rawUrl)
    return `${parsed.pathname}${parsed.search}`
  } catch {
    return '/'
  }
}

function buildUpstreamRequestOptions(
  upstream: URL,
  rawUrl: string | undefined,
  method: string,
  headers: http.OutgoingHttpHeaders,
): http.RequestOptions {
  const defaultPort = upstream.protocol === 'https:' ? 443 : 80
  return {
    protocol: upstream.protocol,
    hostname: upstream.hostname.replace(/^\[|\]$/g, ''),
    port: upstream.port !== '' ? Number(upstream.port) : defaultPort,
    path: safeOriginPath(rawUrl),
    method,
    agent: false,
    headers,
  }
}

function sanitizeRetryUrl(rawUrl: string | undefined): string {
  const safePath = safeOriginPath(rawUrl)
  let parsed: URL
  try {
    parsed = new URL(`http://hub.invalid${safePath}`)
  } catch {
    return '/'
  }
  const normalizedPathname = `/${parsed.pathname.replace(/^[/\\]+/, '')}`
  return `${normalizedPathname}${parsed.search}`
}

function sendOfflineResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  context: ProxyContext,
  target: ProxyTarget,
): void {
  if (res.headersSent || res.destroyed) return
  const safePath = safeOriginPath(req.url)
  let pathname = '/'
  try {
    pathname = new URL(`http://hub.invalid${safePath}`).pathname
  } catch {
    pathname = '/'
  }
  if (prefersHtmlResponse(req, pathname)) {
    const html = renderErrorPage({
      statusCode: 503,
      title: 'Node Offline',
      message: `Node "${target.node.name}" (${target.node.id}) is currently unreachable or timed out over Tailscale.`,
      portalUrl: context.rootUrl.origin,
      retryUrl: sanitizeRetryUrl(req.url),
    })
    sendErrorHtmlResponse(res, 503, html)
    return
  }
  sendJsonResponse(res, 503, {
    error: 'Upstream node is offline or unreachable',
    code: 'node_offline',
    nodeId: target.node.id,
  })
}

/**
 * Stream an HTTP request and response between client and upstream DSH node.
 */
export function proxyHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  context: ProxyContext,
  target: ProxyTarget,
): void {
  const transport = target.node.upstream.protocol === 'https:' ? https : http
  const headers = buildUpstreamHttpHeaders(req.headers, {
    normalizedHost: target.normalizedHost,
    rootProtocol: context.rootUrl.protocol,
    originSecretHeader: context.originSecretHeader,
    remoteAddress: req.socket.remoteAddress,
  })

  const proxyReq = transport.request(
    buildUpstreamRequestOptions(target.node.upstream, req.url, req.method ?? 'GET', headers),
  )

  const clearTimers = attachUpstreamTimers(
    proxyReq,
    context.connectTimeoutMs,
    context.headerTimeoutMs,
  )

  let upstreamResRef: http.IncomingMessage | undefined
  let completed = false

  const abortUpstream = (): void => {
    if (completed) return
    completed = true
    context.activeAborts?.delete(abortUpstream)
    clearTimers()
    req.unpipe(proxyReq)
    proxyReq.destroy()
    upstreamResRef?.destroy()
    if (!res.destroyed) {
      res.destroy()
    }
  }

  context.activeAborts?.add(abortUpstream)

  req.once('aborted', abortUpstream)
  res.once('close', () => {
    if (!res.writableFinished) {
      abortUpstream()
    } else {
      context.activeAborts?.delete(abortUpstream)
    }
  })

  proxyReq.on('continue', () => {
    if (!res.headersSent && !res.destroyed) {
      res.writeContinue()
    }
  })

  proxyReq.on('response', upstreamRes => {
    clearTimers()
    upstreamResRef = upstreamRes
    if (completed || res.destroyed) {
      upstreamRes.destroy()
      return
    }

    const outHeaders = buildDownstreamResponseHeaders(
      upstreamRes.headers,
      context.rootUrl.protocol === 'https:',
    )
    const statusCode = upstreamRes.statusCode ?? 502
    res.writeHead(statusCode, upstreamRes.statusMessage, outHeaders)
    res.flushHeaders?.()

    upstreamRes.on('error', () => {
      completed = true
      context.activeAborts?.delete(abortUpstream)
      if (!res.destroyed) {
        res.destroy()
      }
    })

    res.once('finish', () => {
      completed = true
      context.activeAborts?.delete(abortUpstream)
    })

    upstreamRes.pipe(res)
  })

  proxyReq.on('error', () => {
    clearTimers()
    if (completed) return
    completed = true
    context.activeAborts?.delete(abortUpstream)
    req.unpipe(proxyReq)
    if (!res.headersSent) {
      sendOfflineResponse(req, res, context, target)
    } else if (!res.destroyed) {
      res.destroy()
    }
  })

  const expectHeader = req.headers.expect
  const expectValue = Array.isArray(expectHeader) ? expectHeader.join(',') : (expectHeader ?? '')
  if (expectValue.toLowerCase().includes('100-continue')) {
    proxyReq.flushHeaders()
  }

  req.on('error', abortUpstream)
  req.pipe(proxyReq)
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, '')
}

function formatRawHeaders(
  rawHeaders: string[],
  options: { isHttps: boolean; stripHopByHop: boolean },
): string {
  const connectionTokens = new Set<string>()
  if (options.stripHopByHop) {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const name = rawHeaders[i]
      const value = rawHeaders[i + 1]
      if (name !== undefined && value !== undefined && name.toLowerCase() === 'connection') {
        for (const part of value.split(',')) {
          const token = part.trim().toLowerCase()
          if (token.length > 0) connectionTokens.add(token)
        }
      }
    }
  }

  const lines: string[] = []
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const rawName = rawHeaders[i]
    const rawValue = rawHeaders[i + 1]
    if (rawName === undefined || rawValue === undefined) continue
    const lower = rawName.toLowerCase()
    if (options.stripHopByHop && (STATIC_HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower))) {
      continue
    }
    let finalValue = sanitizeHeaderValue(rawValue)
    if (lower === 'set-cookie' && options.isHttps) {
      if (!/(?:^|;)\s*secure\s*(?:;|$)/i.test(finalValue)) {
        finalValue = `${finalValue}; Secure`
      }
    }
    lines.push(`${sanitizeHeaderValue(rawName)}: ${finalValue}\r\n`)
  }
  return lines.join('')
}

function writeRawSocketStatusAndClose(
  socket: Duplex,
  statusLine: string,
  body: string,
): void {
  if (socket.destroyed) return
  const payload = Buffer.from(body, 'utf8')
  socket.end(
    `${statusLine}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${String(payload.byteLength)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n${body}`,
  )
}

/**
 * Proxy a raw HTTP Upgrade / WebSocket connection to an upstream DSH node.
 */
export function proxyWebSocketUpgrade(
  req: http.IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  context: ProxyContext,
  target: ProxyTarget,
): void {
  const transport = target.node.upstream.protocol === 'https:' ? https : http
  const headers = buildUpstreamUpgradeHeaders(req.headers, {
    normalizedHost: target.normalizedHost,
    rootProtocol: context.rootUrl.protocol,
    originSecretHeader: context.originSecretHeader,
    remoteAddress: req.socket.remoteAddress,
  })

  context.activeSockets.add(clientSocket)
  const untrackClient = (): void => {
    context.activeSockets.delete(clientSocket)
  }
  clientSocket.once('close', untrackClient)

  const proxyReq = transport.request(
    buildUpstreamRequestOptions(target.node.upstream, req.url, req.method ?? 'GET', headers),
  )

  const clearTimers = attachUpstreamTimers(
    proxyReq,
    context.connectTimeoutMs,
    context.headerTimeoutMs,
  )

  let settled = false

  const abortUpgrade = (): void => {
    if (!settled) {
      settled = true
      clearTimers()
      proxyReq.destroy()
    }
    if (!clientSocket.destroyed) clientSocket.destroy()
  }
  context.activeAborts?.add(abortUpgrade)

  clientSocket.once('error', () => {
    context.activeAborts?.delete(abortUpgrade)
    abortUpgrade()
  })

  proxyReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    clearTimers()
    context.activeAborts?.delete(abortUpgrade)
    if (settled || clientSocket.destroyed) {
      upstreamSocket.destroy()
      return
    }
    settled = true

    context.activeSockets.add(upstreamSocket)
    const cleanupBoth = (): void => {
      context.activeSockets.delete(upstreamSocket)
      context.activeSockets.delete(clientSocket)
      if (!clientSocket.destroyed) clientSocket.destroy()
      if (!upstreamSocket.destroyed) upstreamSocket.destroy()
    }

    const statusCode = upstreamRes.statusCode ?? 101
    const statusMessage = sanitizeHeaderValue(upstreamRes.statusMessage || 'Switching Protocols')
    const rawHeaderBlock = formatRawHeaders(upstreamRes.rawHeaders, {
      isHttps: context.rootUrl.protocol === 'https:',
      stripHopByHop: false,
    })

    clientSocket.write(`HTTP/1.1 ${String(statusCode)} ${statusMessage}\r\n${rawHeaderBlock}\r\n`)
    if (upstreamHead.length > 0) {
      clientSocket.write(upstreamHead)
    }
    if (head.length > 0) {
      upstreamSocket.write(head)
    }

    upstreamSocket.once('error', cleanupBoth)
    upstreamSocket.once('close', cleanupBoth)
    clientSocket.once('error', cleanupBoth)
    clientSocket.once('close', cleanupBoth)

    upstreamSocket.pipe(clientSocket)
    clientSocket.pipe(upstreamSocket)
  })

  proxyReq.on('response', upstreamRes => {
    clearTimers()
    context.activeAborts?.delete(abortUpgrade)
    if (settled || clientSocket.destroyed) {
      upstreamRes.destroy()
      return
    }
    settled = true

    const statusCode = upstreamRes.statusCode ?? 502
    const statusMessage = sanitizeHeaderValue(upstreamRes.statusMessage || 'Bad Gateway')
    const rawHeaderBlock = formatRawHeaders(upstreamRes.rawHeaders, {
      isHttps: context.rootUrl.protocol === 'https:',
      stripHopByHop: true,
    })

    clientSocket.write(
      `HTTP/1.1 ${String(statusCode)} ${statusMessage}\r\n${rawHeaderBlock}Connection: close\r\n\r\n`,
    )
    upstreamRes.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy()
    })
    upstreamRes.pipe(clientSocket)
  })

  proxyReq.on('error', () => {
    clearTimers()
    context.activeAborts?.delete(abortUpgrade)
    if (settled) return
    settled = true
    writeRawSocketStatusAndClose(
      clientSocket,
      'HTTP/1.1 503 Service Unavailable',
      'Upstream node is offline or unreachable',
    )
  })

  proxyReq.end()
}
