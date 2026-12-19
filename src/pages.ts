/** Hub portal HTML and self-contained error/offline HTML page renderers. */

import type http from 'node:http'
import type { NodeProbeStatus } from './probe.ts'

export const PORTAL_CSP =
  "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'"

export const ERROR_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export interface RenderPortalPageOptions {
  rootUrl: URL
  nodes: readonly NodeProbeStatus[]
  operatorEmail?: string | undefined
}

/**
 * Render the root Hub portal page with external-only CSS/JS (zero inline scripts or styles).
 * Never emits upstream Tailscale IPs or ports.
 */
export function renderPortalPage(options: RenderPortalPageOptions): string {
  const { rootUrl, nodes, operatorEmail } = options
  const onlineCount = nodes.filter(node => node.online).length
  const totalCount = nodes.length

  const cardsHtml =
    totalCount === 0
      ? `<div class="empty-state">
          <h2>No nodes configured</h2>
          <p>Add nodes to your static configuration file to connect to Tailscale DSH instances.</p>
        </div>`
      : nodes
          .map(node => {
            const safeId = escapeHtml(node.id)
            const safeName = escapeHtml(node.name)
            const safeHost = escapeHtml(`${node.id}.${rootUrl.host}`)
            const href = escapeHtml(`${rootUrl.protocol}//${node.id}.${rootUrl.host}`)
            const badgeClass = node.online ? 'badge badge-online' : 'badge badge-offline'
            const badgeText = node.online ? 'Online' : 'Offline'

            const descHtml =
              node.description !== undefined
                ? `<p class="node-desc">${escapeHtml(node.description)}</p>`
                : ''

            const chips: string[] = []
            if (node.httpStatus !== undefined) {
              chips.push(`<span class="meta-chip">HTTP ${escapeHtml(String(node.httpStatus))}</span>`)
            } else if (node.reason !== undefined) {
              chips.push(`<span class="meta-chip">${escapeHtml(node.reason)}</span>`)
            }
            chips.push(`<span class="meta-chip">${escapeHtml(String(node.latencyMs))} ms</span>`)

            return `<a class="node-card" href="${href}" data-node-id="${safeId}">
              <div class="node-card-top">
                <div>
                  <h2 class="node-name">${safeName}</h2>
                  <p class="node-id">${safeHost}</p>
                </div>
                <span class="${badgeClass}">${badgeText}</span>
              </div>
              ${descHtml}
              <div class="node-meta">${chips.join('')}</div>
            </a>`
          })
          .join('\n')

  const subtitle =
    operatorEmail !== undefined
      ? `Signed in as ${escapeHtml(operatorEmail)}`
      : 'Tailscale DSH reverse proxy portal'

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>DSH Hub</title>
  <link rel="stylesheet" href="/_hub/portal.css">
  <script defer src="/_hub/portal.js"></script>
</head>
<body>
  <main class="hub-shell">
    <header class="hub-header">
      <div>
        <h1 class="hub-title">DSH Hub</h1>
        <p class="hub-subtitle">${subtitle}</p>
      </div>
      <div class="hub-actions">
        <button id="refresh-btn" class="hub-btn" type="button">Refresh</button>
      </div>
    </header>
    <p id="status-line" class="hub-status-bar">${String(onlineCount)} / ${String(totalCount)} nodes online</p>
    <section id="node-grid" class="node-grid" data-root-host="${escapeHtml(rootUrl.host)}" data-root-protocol="${escapeHtml(rootUrl.protocol)}">
      ${cardsHtml}
    </section>
  </main>
</body>
</html>
`
}

export interface RenderErrorPageOptions {
  statusCode: 400 | 401 | 403 | 404 | 503
  title: string
  message: string
  portalUrl?: string | undefined
  retryUrl?: string | undefined
}

/**
 * Render a self-contained Hub error or offline HTML page with inline style and zero script.
 */
export function renderErrorPage(options: RenderErrorPageOptions): string {
  const safeTitle = escapeHtml(options.title)
  const safeMessage = escapeHtml(options.message)
  const actions: string[] = []
  if (options.retryUrl !== undefined) {
    actions.push(`<a class="btn btn-primary" href="${escapeHtml(options.retryUrl)}">Retry</a>`)
  }
  if (options.portalUrl !== undefined) {
    actions.push(`<a class="btn" href="${escapeHtml(options.portalUrl)}">Back to Portal</a>`)
  }
  const actionsHtml = actions.length > 0 ? `<div class="actions">${actions.join('')}</div>` : ''

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${String(options.statusCode)} ${safeTitle}</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 1.5rem;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f6f7f9;
      color: #111827;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #0b0f17; color: #f3f4f6; }
      .card { background: #131a26 !important; border-color: #283449 !important; }
      .msg { color: #9ca3af !important; }
      .btn { background: #1c2536 !important; border-color: #283449 !important; color: #f3f4f6 !important; }
    }
    .card {
      width: 100%;
      max-width: 480px;
      padding: 1.75rem;
      border-radius: 0.75rem;
      border: 1px solid #d8dee6;
      background: #ffffff;
    }
    .code {
      margin: 0 0 0.5rem;
      font-size: 0.85rem;
      font-weight: 700;
      color: #b91c1c;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    h1 { margin: 0 0 0.75rem; font-size: 1.35rem; }
    .msg { margin: 0; font-size: 0.95rem; line-height: 1.55; color: #4b5563; }
    .actions { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-top: 1.25rem; }
    .btn {
      display: inline-block;
      padding: 0.5rem 0.95rem;
      border-radius: 0.5rem;
      border: 1px solid #d8dee6;
      background: #f9fafb;
      color: #111827;
      text-decoration: none;
      font-size: 0.875rem;
      font-weight: 600;
    }
    .btn-primary {
      background: #2563eb !important;
      border-color: #2563eb !important;
      color: #ffffff !important;
    }
  </style>
</head>
<body>
  <main class="card">
    <p class="code">HTTP ${String(options.statusCode)}</p>
    <h1>${safeTitle}</h1>
    <p class="msg">${safeMessage}</p>
    ${actionsHtml}
  </main>
</body>
</html>
`
}

export function prefersHtmlResponse(req: http.IncomingMessage, pathname: string): boolean {
  if (req.method !== 'GET') return false
  if (pathname.startsWith('/api/')) return false
  const accept = req.headers.accept
  const acceptValue = Array.isArray(accept) ? accept.join(',') : (accept ?? '')
  return acceptValue.toLowerCase().includes('text/html')
}

export function sendHtmlResponse(
  res: http.ServerResponse,
  statusCode: number,
  html: string,
  csp: string,
): void {
  if (res.headersSent) return
  const body = Buffer.from(html, 'utf8')
  res.writeHead(statusCode, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': csp,
  })
  res.end(body)
}

export function sendErrorHtmlResponse(
  res: http.ServerResponse,
  statusCode: 400 | 401 | 403 | 404 | 503,
  html: string,
): void {
  sendHtmlResponse(res, statusCode, html, ERROR_CSP)
}

export function sendJsonResponse(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  if (res.headersSent) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}
