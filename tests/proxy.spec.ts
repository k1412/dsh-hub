import http from 'node:http'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import type { NodeConfig } from '../src/config.ts'
import { proxyHttpRequest, proxyWebSocketUpgrade, type ProxyContext } from '../src/proxy.ts'

interface ManagedServer {
  server: http.Server
  url: URL
  close: () => Promise<void>
}

const cleanups: Array<() => Promise<void>> = []

async function startRawHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  options?: {
    onUpgrade?: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void
    onCheckContinue?: (req: http.IncomingMessage, res: http.ServerResponse) => void
  },
): Promise<ManagedServer> {
  const server = http.createServer(handler)
  const sockets = new Set<Duplex>()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  if (options?.onCheckContinue !== undefined) {
    server.on('checkContinue', options.onCheckContinue)
  }
  if (options?.onUpgrade !== undefined) {
    server.on('upgrade', (req, socket, head) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      options.onUpgrade?.(req, socket, head)
    })
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address()
  if (addr === null || typeof addr === 'string') {
    throw new Error('Unexpected server address')
  }
  const close = (): Promise<void> =>
    new Promise<void>(resolve => {
      for (const s of sockets) {
        if (!s.destroyed) s.destroy()
      }
      sockets.clear()
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
  cleanups.push(close)
  return { server, url: new URL(`http://127.0.0.1:${String(addr.port)}`), close }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn !== undefined) await fn()
  }
})

function makeContext(overrides: Partial<ProxyContext> = {}): ProxyContext {
  return {
    rootUrl: new URL('https://hub.example.com'),
    originSecretHeader: 'x-edge-secret',
    connectTimeoutMs: 1_000,
    headerTimeoutMs: 1_000,
    activeSockets: new Set<Duplex>(),
    ...overrides,
  }
}

function makeNode(upstream: URL, id = 'home'): NodeConfig {
  return {
    id,
    name: 'Home Node',
    upstream,
    probePath: '/',
  }
}

describe('HTTP reverse proxy', () => {
  it('strips perimeter & hop-by-hop headers, preserves Host/Origin/Cookie/Set-Cookie[] with ; Secure, and passes 401 verbatim', async () => {
    let seenHeaders: http.IncomingHttpHeaders | undefined
    const upstream = await startRawHttpServer((req, res) => {
      seenHeaders = req.headers
      res.writeHead(401, {
        'content-type': 'text/html; charset=utf-8',
        connection: 'keep-alive, x-upstream-hop',
        'x-upstream-hop': 'drop-me',
        'set-cookie': [
          'dsh-auth-1=abc; HttpOnly; SameSite=Strict; Path=/',
          'dsh-auth-2=xyz; HttpOnly; Secure; Path=/',
        ],
      })
      res.end('Connect to this Host')
    })

    const ctx = makeContext()
    const node = makeNode(upstream.url)
    const proxy = await startRawHttpServer((req, res) => {
      proxyHttpRequest(req, res, ctx, { node, normalizedHost: 'home.hub.example.com' })
    })

    const response = await new Promise<{
      statusCode: number | undefined
      headers: http.IncomingHttpHeaders
      body: string
    }>((resolve, reject) => {
      const req = http.request(
        `${proxy.url.origin}/?foo=bar`,
        {
          method: 'POST',
          headers: {
            host: 'home.hub.example.com',
            origin: 'https://home.hub.example.com',
            referer: 'https://home.hub.example.com/',
            'sec-fetch-site': 'same-origin',
            cookie: 'session=abc',
            'x-dsh-origin-secret': 'secret-val',
            'x-edge-secret': 'custom-secret-val',
            'cf-access-jwt-assertion': 'jwt-token',
            'cf-access-authenticated-user-email': 'op@example.com',
            'cf-connecting-ip': '203.0.113.5',
            'cf-ray': 'ray-123',
            'cf-visitor': '{"scheme":"https"}',
            'cf-ipcountry': 'US',
            connection: 'keep-alive, x-client-hop',
            'x-client-hop': 'strip-me',
            'keep-alive': 'timeout=5',
            'proxy-authorization': 'Basic secret',
          },
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', c => chunks.push(Buffer.from(c)))
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            })
          })
        },
      )
      req.on('error', reject)
      req.end('hello')
    })

    expect(seenHeaders?.host).toBe('home.hub.example.com')
    expect(seenHeaders?.origin).toBe('https://home.hub.example.com')
    expect(seenHeaders?.referer).toBe('https://home.hub.example.com/')
    expect(seenHeaders?.['sec-fetch-site']).toBe('same-origin')
    expect(seenHeaders?.cookie).toBe('session=abc')
    expect(seenHeaders?.['x-forwarded-proto']).toBe('https')
    expect(seenHeaders?.['x-forwarded-host']).toBe('home.hub.example.com')
    expect(seenHeaders?.['x-forwarded-for']).toBeTruthy()

    for (const stripped of [
      'x-dsh-origin-secret',
      'x-edge-secret',
      'cf-access-jwt-assertion',
      'cf-access-authenticated-user-email',
      'cf-connecting-ip',
      'cf-ray',
      'cf-visitor',
      'cf-ipcountry',
      'x-client-hop',
      'keep-alive',
      'proxy-authorization',
    ]) {
      expect(seenHeaders?.[stripped]).toBeUndefined()
    }

    expect(response.statusCode).toBe(401)
    expect(response.body).toBe('Connect to this Host')
    expect(response.headers['x-upstream-hop']).toBeUndefined()
    expect(response.headers['set-cookie']).toEqual([
      'dsh-auth-1=abc; HttpOnly; SameSite=Strict; Path=/; Secure',
      'dsh-auth-2=xyz; HttpOnly; Secure; Path=/',
    ])
  })

  it('streams SSE responses past headerTimeoutMs without buffering or premature timeout', async () => {
    const upstream = await startRawHttpServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      })
      res.write('data: event-1\n\n')
      setTimeout(() => {
        if (!res.writableEnded) {
          res.write('data: event-2\n\n')
          res.end()
        }
      }, 150)
    })

    // headerTimeoutMs is 80ms, shorter than total stream duration 150ms!
    const ctx = makeContext({ headerTimeoutMs: 80 })
    const node = makeNode(upstream.url)
    const proxy = await startRawHttpServer((req, res) => {
      proxyHttpRequest(req, res, ctx, { node, normalizedHost: 'home.hub.example.com' })
    })

    const events: string[] = []
    await new Promise<void>((resolve, reject) => {
      http.get(`${proxy.url.origin}/events`, res => {
        expect(res.statusCode).toBe(200)
        res.on('data', chunk => {
          events.push(Buffer.from(chunk).toString('utf8'))
        })
        res.on('end', () => resolve())
      }).on('error', reject)
    })

    expect(events.length).toBeGreaterThanOrEqual(2)
    expect(events.join('')).toBe('data: event-1\n\ndata: event-2\n\n')
  })

  it('forwards Expect: 100-continue and cleans up upstream on client abort', async () => {
    let upstreamAborted = false
    const upstream = await startRawHttpServer(
      (req, res) => {
        req.on('aborted', () => {
          upstreamAborted = true
        })
        res.on('close', () => {
          if (!res.writableFinished) upstreamAborted = true
        })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: open\n\n')
      },
      {
        onCheckContinue: (req, res) => {
          res.writeContinue()
          const chunks: Buffer[] = []
          req.on('data', c => chunks.push(Buffer.from(c)))
          req.on('end', () => {
            res.writeHead(200, { 'content-type': 'text/plain' })
            res.end(`received:${Buffer.concat(chunks).toString('utf8')}`)
          })
        },
      },
    )

    const ctx = makeContext()
    const node = makeNode(upstream.url)
    const proxy = await startRawHttpServer(
      (req, res) => {
        proxyHttpRequest(req, res, ctx, { node, normalizedHost: 'home.hub.example.com' })
      },
      {
        onCheckContinue: (req, res) => {
          proxyHttpRequest(req, res, ctx, { node, normalizedHost: 'home.hub.example.com' })
        },
      },
    )

    // 100-continue flow
    const putBody = await new Promise<string>((resolve, reject) => {
      let sawContinue = false
      const req = http.request(
        `${proxy.url.origin}/upload`,
        {
          method: 'PUT',
          headers: {
            expect: '100-continue',
            'content-length': '7',
          },
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', c => chunks.push(Buffer.from(c)))
          res.on('end', () => {
            expect(sawContinue).toBe(true)
            resolve(Buffer.concat(chunks).toString('utf8'))
          })
        },
      )
      req.on('continue', () => {
        sawContinue = true
        req.end('payload')
      })
      req.on('error', reject)
      req.flushHeaders()
    })
    expect(putBody).toBe('received:payload')

    // Client abort flow
    await new Promise<void>((resolve, reject) => {
      const req = http.get(`${proxy.url.origin}/stream`, res => {
        res.once('data', () => {
          req.destroy()
          setTimeout(resolve, 60)
        })
      })
      req.on('error', err => {
        if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') return
        reject(err)
      })
    })
    expect(upstreamAborted).toBe(true)
  })

  it('returns 503 offline HTML/JSON without leaking upstream IP or port', async () => {
    const dead = await startRawHttpServer((_req, res) => res.end())
    const deadUrl = dead.url
    await dead.close()

    const ctx = makeContext()
    const node = makeNode(deadUrl)
    const proxy = await startRawHttpServer((req, res) => {
      proxyHttpRequest(req, res, ctx, { node, normalizedHost: 'home.hub.example.com' })
    })

    const htmlRes = await fetch(`${proxy.url.origin}/`, {
      headers: { accept: 'text/html' },
    })
    expect(htmlRes.status).toBe(503)
    expect(htmlRes.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(htmlRes.headers.get('cache-control')).toBe('no-store')
    const htmlBody = await htmlRes.text()
    expect(htmlBody).toContain('Node Offline')
    expect(htmlBody).toContain('https://hub.example.com')
    expect(htmlBody).not.toContain('127.0.0.1')
    expect(htmlBody).not.toContain(deadUrl.port)

    const apiRes = await fetch(`${proxy.url.origin}/api/state`)
    expect(apiRes.status).toBe(503)
    const apiBody = await apiRes.text()
    expect(apiBody).not.toContain('127.0.0.1')
    expect(apiBody).not.toContain(deadUrl.port)
  })
})

describe('WebSocket upgrade reverse proxy', () => {
  it('proxies 101 WebSocket upgrades bidirectionally and strips perimeter headers', async () => {
    const wss = new WebSocketServer({ noServer: true })
    let upgradeHeaders: http.IncomingHttpHeaders | undefined

    const upstream = await startRawHttpServer((_req, res) => {
      res.writeHead(404)
      res.end()
    }, {
      onUpgrade: (req, socket, head) => {
        upgradeHeaders = req.headers
        wss.handleUpgrade(req, socket, head, ws => {
          ws.on('message', (data, isBinary) => {
            ws.send(isBinary ? data : `echo:${data.toString()}`)
          })
        })
      },
    })
    cleanups.push(async () => {
      await new Promise<void>(resolve => wss.close(() => resolve()))
    })

    const ctx = makeContext()
    const node = makeNode(upstream.url)
    const proxy = await startRawHttpServer(
      (_req, res) => {
        res.writeHead(404)
        res.end()
      },
      {
        onUpgrade: (req, socket, head) => {
          proxyWebSocketUpgrade(req, socket, head, ctx, {
            node,
            normalizedHost: 'home.hub.example.com',
          })
        },
      },
    )

    const ws = new WebSocket(`ws://127.0.0.1:${proxy.url.port}/api/remote.mux`, {
      headers: {
        host: 'home.hub.example.com',
        origin: 'https://home.hub.example.com',
        'x-edge-secret': 'strip-me',
        'cf-access-jwt-assertion': 'strip-jwt',
      },
    })

    const reply = await new Promise<string>((resolve, reject) => {
      ws.on('error', reject)
      ws.on('open', () => {
        ws.send('mux-ping')
      })
      ws.on('message', data => {
        resolve(data.toString())
      })
    })

    expect(reply).toBe('echo:mux-ping')
    expect(ctx.activeSockets.size).toBeGreaterThanOrEqual(1)
    expect(upgradeHeaders?.host).toBe('home.hub.example.com')
    expect(upgradeHeaders?.origin).toBe('https://home.hub.example.com')
    expect(upgradeHeaders?.['x-edge-secret']).toBeUndefined()
    expect(upgradeHeaders?.['cf-access-jwt-assertion']).toBeUndefined()

    await new Promise<void>(resolve => {
      ws.once('close', () => resolve())
      ws.close()
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(ctx.activeSockets.size).toBe(0)
  })

  it('preserves initial head and upstreamHead bytes on raw 101 upgrade', async () => {
    const upstream = await startRawHttpServer(
      (_req, res) => res.end(),
      {
        onUpgrade: (_req, socket, head) => {
          socket.write(
            'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nUPSTREAM_EARLY:',
          )
          if (head.length > 0) {
            socket.write(head)
          }
          socket.on('data', chunk => {
            socket.write(chunk)
          })
        },
      },
    )

    const ctx = makeContext()
    const node = makeNode(upstream.url)
    const proxy = await startRawHttpServer(
      (_req, res) => res.end(),
      {
        onUpgrade: (req, socket, head) => {
          proxyWebSocketUpgrade(req, socket, head, ctx, {
            node,
            normalizedHost: 'home.hub.example.com',
          })
        },
      },
    )

    const received = await new Promise<string>((resolve, reject) => {
      const client = net.connect(Number(proxy.url.port), '127.0.0.1', () => {
        client.write(
          'GET /raw-ws HTTP/1.1\r\nHost: home.hub.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nCLIENT_EARLY',
        )
      })
      const chunks: Buffer[] = []
      client.on('data', chunk => {
        chunks.push(chunk)
        const text = Buffer.concat(chunks).toString('utf8')
        if (text.includes('UPSTREAM_EARLY:CLIENT_EARLY')) {
          client.end()
          resolve(text)
        }
      })
      client.on('error', reject)
    })

    expect(received).toContain('HTTP/1.1 101 Switching Protocols')
    expect(received).toContain('UPSTREAM_EARLY:CLIENT_EARLY')
  })

  it('relays non-101 401/403 upgrade rejections verbatim', async () => {
    const upstream = await startRawHttpServer(
      (_req, res) => res.end(),
      {
        onUpgrade: (_req, socket) => {
          const body = '{"error":"unauthenticated"}'
          socket.end(
            `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`,
          )
        },
      },
    )

    const ctx = makeContext()
    const node = makeNode(upstream.url)
    const proxy = await startRawHttpServer(
      (_req, res) => res.end(),
      {
        onUpgrade: (req, socket, head) => {
          proxyWebSocketUpgrade(req, socket, head, ctx, {
            node,
            normalizedHost: 'home.hub.example.com',
          })
        },
      },
    )

    const rawResponse = await new Promise<string>((resolve, reject) => {
      const client = net.connect(Number(proxy.url.port), '127.0.0.1', () => {
        client.write(
          'GET /api/remote.mux HTTP/1.1\r\nHost: home.hub.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
        )
      })
      const chunks: Buffer[] = []
      client.on('data', chunk => chunks.push(chunk))
      client.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      client.on('error', reject)
    })

    expect(rawResponse).toContain('HTTP/1.1 401 Unauthorized')
    expect(rawResponse).toContain('{"error":"unauthenticated"}')
  })
})
