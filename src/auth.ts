/** Cloudflare Access JWT, private-origin authorization, and stateless node-origin ticket/session handover. */

import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey,
} from 'jose'

/** Header subset accepted from Node HTTP and WebSocket upgrade requests. */
export type HubRequestHeaders = Readonly<Record<string, string | string[] | undefined>>

/** Cloudflare Access verification configuration. */
export interface CloudflareAccessConfig {
  /** Team hostname, for example `team.cloudflareaccess.com`. */
  teamDomain: string
  /** Exact Access application audience tag. */
  audience: string
  /** Complete human-operator email allowlist. */
  operatorEmails: readonly string[]
  /** Injectable key resolver used by hermetic tests. */
  keyResolver?: JWTVerifyGetKey | undefined
}

/** Authenticated human operator. */
export interface HubHumanPrincipal {
  kind: 'human'
  email: string
  subject: string
  expiresAt: number
}

/** Authenticated Cloudflare service-token identity. */
export interface HubServicePrincipal {
  kind: 'service'
  commonName: string
  expiresAt: number
}

interface AccessPayload extends JWTPayload {
  type?: string
  email?: string
  common_name?: string
}

/** Classified authentication failure safe for an HTTP status mapping. */
export class HubAuthError extends Error {
  public constructor(public readonly code: 'missing' | 'invalid' | 'forbidden') {
    super(`Hub authentication ${code}`)
    this.name = 'HubAuthError'
  }
}

function singleHeader(headers: HubRequestHeaders, name: string): string | undefined {
  const lower = name.toLowerCase()
  let value = headers[lower] ?? headers[name]
  if (value === undefined) {
    for (const [key, entry] of Object.entries(headers)) {
      if (key.toLowerCase() === lower) {
        value = entry
        break
      }
    }
  }
  return Array.isArray(value) ? value[0] : value
}

function normalizeTeamDomain(value: string): string {
  const domain = value.trim().toLowerCase()
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.cloudflareaccess\.com$/.test(domain)) {
    throw new Error('Cloudflare Access team domain must be a cloudflareaccess.com hostname')
  }
  return domain
}

/** Validates origin assertions with live-rotated Cloudflare signing keys. */
export class CloudflareAccessVerifier {
  private readonly issuer: string
  private readonly keyResolver: JWTVerifyGetKey
  private readonly operatorEmails: Set<string>

  public constructor(private readonly config: CloudflareAccessConfig) {
    const teamDomain = normalizeTeamDomain(config.teamDomain)
    if (config.audience.trim().length === 0 || config.audience.length > 512) {
      throw new Error('Invalid Cloudflare Access audience')
    }
    this.issuer = `https://${teamDomain}`
    this.keyResolver = config.keyResolver
      ?? createRemoteJWKSet(new URL(`${this.issuer}/cdn-cgi/access/certs`), {
        cooldownDuration: 30_000,
        timeoutDuration: 5_000,
      })
    this.operatorEmails = new Set(config.operatorEmails.map(email => email.trim().toLowerCase()))
    if (this.operatorEmails.size === 0 || this.operatorEmails.has('')) {
      throw new Error('At least one valid operator email is required')
    }
  }

  /**
   * Verify a human Access application token and exact email allowlist membership.
   * @param headers - request headers containing the Access assertion.
   * @returns authenticated allowlisted human principal.
   */
  public async verifyHuman(headers: HubRequestHeaders): Promise<HubHumanPrincipal> {
    const payload = await this.verify(headers)
    const email = payload.email?.trim().toLowerCase()
    if (
      email === undefined
      || !this.operatorEmails.has(email)
      || typeof payload.sub !== 'string'
      || payload.sub.length === 0
      || typeof payload.exp !== 'number'
    ) {
      throw new HubAuthError('forbidden')
    }
    return { kind: 'human', email, subject: payload.sub, expiresAt: payload.exp }
  }

  /**
   * Verify a service-token Access application token and return its Client ID claim.
   * @param headers - request headers containing the Access assertion.
   * @returns authenticated service-token principal.
   */
  public async verifyService(headers: HubRequestHeaders): Promise<HubServicePrincipal> {
    const payload = await this.verify(headers)
    const commonName = payload.common_name?.trim()
    if (commonName === undefined || commonName.length === 0 || payload.email !== undefined || typeof payload.exp !== 'number') {
      throw new HubAuthError('forbidden')
    }
    return { kind: 'service', commonName, expiresAt: payload.exp }
  }

  private async verify(headers: HubRequestHeaders): Promise<AccessPayload> {
    const token = singleHeader(headers, 'cf-access-jwt-assertion')
    if (token === undefined || token.trim().length === 0) throw new HubAuthError('missing')
    try {
      const result = await jwtVerify<AccessPayload>(token, this.keyResolver, {
        algorithms: ['RS256'],
        issuer: this.issuer,
        audience: this.config.audience,
        clockTolerance: 5,
        requiredClaims: ['aud', 'exp', 'iat', 'iss', 'type'],
      })
      if (result.payload.type !== 'app' || typeof result.payload.exp !== 'number') {
        throw new HubAuthError('invalid')
      }
      return result.payload
    } catch (error) {
      if (error instanceof HubAuthError) throw error
      throw new HubAuthError('invalid')
    }
  }
}

const HEADER_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/

/** Application-layer guard that rejects direct origin traffic missing a proxy-held secret. */
export class HubOriginGuard {
  public readonly headerName: string
  private readonly expected: Buffer

  public constructor(secret: string, headerName = 'x-dsh-origin-secret') {
    if (secret.trim().length < 32) {
      throw new Error('Hub origin secret must contain at least 32 non-whitespace characters')
    }
    const normalizedHeader = headerName.trim().toLowerCase()
    if (!HEADER_TOKEN_PATTERN.test(normalizedHeader)) {
      throw new Error('Invalid origin secret header name')
    }
    this.headerName = normalizedHeader
    this.expected = createHash('sha256').update(secret, 'utf8').digest()
  }

  /**
   * Return whether a request carries the configured secret without timing-leaky string comparison.
   * @param headers - origin request headers after trusted proxy normalization.
   * @returns whether the injected proxy secret matches.
   */
  public permits(headers: HubRequestHeaders): boolean {
    const candidate = singleHeader(headers, this.headerName)
    if (candidate === undefined || candidate.length === 0) return false
    const actual = createHash('sha256').update(candidate, 'utf8').digest()
    return timingSafeEqual(this.expected, actual)
  }
}

export const HTTPS_HUB_SESSION_COOKIE = '__Host-dsh_hub_session'
export const HTTP_HUB_SESSION_COOKIE = 'dsh_hub_session'
const HUB_SESSION_COOKIE_NAMES = new Set([HTTPS_HUB_SESSION_COOKIE, HTTP_HUB_SESSION_COOKIE])

const TICKET_TTL_MS = 60_000
const MAX_SESSION_TTL_MS = 12 * 60 * 60 * 1_000
const MAX_CONSUMED_TICKETS = 4_096

interface SignedNodeTokenPayload {
  v: 1
  k: 'ticket' | 'session'
  n: string
  e: string
  s: string
  x: number
  t: number
  j?: string
}

export interface NodeSessionBrokerOptions {
  readonly isHttps: boolean
  readonly secretSeed?: string | undefined
  readonly now?: (() => number) | undefined
}

/** Strip Hub-internal perimeter session cookies before proxying requests to upstream DSH nodes. */
export function stripHubSessionCookies(cookieHeader: string | string[] | undefined): string | undefined {
  if (cookieHeader === undefined) return undefined
  const rawParts = Array.isArray(cookieHeader) ? cookieHeader : [cookieHeader]
  const kept: string[] = []
  for (const raw of rawParts) {
    for (const pair of raw.split(';')) {
      const trimmed = pair.trim()
      if (trimmed.length === 0) continue
      const eqIdx = trimmed.indexOf('=')
      const name = (eqIdx === -1 ? trimmed : trimmed.slice(0, eqIdx)).trim()
      if (HUB_SESSION_COOKIE_NAMES.has(name)) continue
      kept.push(trimmed)
    }
  }
  return kept.length > 0 ? kept.join('; ') : undefined
}

/**
 * Stateless HMAC-SHA256 ticket + host-only session cookie broker that bridges
 * Cloudflare Access authentication on the apex Hub domain (`ai.example.com`) to
 * second-level node subdomains (`<node>.ai.example.com`) terminated directly at an origin TLS proxy.
 */
export class NodeSessionBroker {
  public readonly cookieName: string
  private readonly isHttps: boolean
  private readonly signingKey: Buffer
  private readonly now: () => number
  private readonly consumedTickets = new Map<string, number>()

  public constructor(options: NodeSessionBrokerOptions) {
    this.isHttps = options.isHttps
    this.cookieName = options.isHttps ? HTTPS_HUB_SESSION_COOKIE : HTTP_HUB_SESSION_COOKIE
    const seed = options.secretSeed !== undefined && options.secretSeed.length >= 32
      ? Buffer.from(options.secretSeed, 'utf8')
      : randomBytes(32)
    this.signingKey = Buffer.from(hkdfSync('sha256', seed, '', 'dsh-hub-node-session-v1', 32))
    this.now = options.now ?? (() => Date.now())
  }

  private signPayload(payload: SignedNodeTokenPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const mac = createHmac('sha256', this.signingKey).update(encoded, 'utf8').digest('base64url')
    return `${encoded}.${mac}`
  }

  private verifyPayload(
    token: string,
    expectedKind: 'ticket' | 'session',
    expectedNodeId: string,
    nowMs: number,
  ): SignedNodeTokenPayload | undefined {
    if (token.length === 0 || token.length > 2_048) return undefined
    const dotIndex = token.indexOf('.')
    if (dotIndex <= 0 || dotIndex !== token.lastIndexOf('.')) return undefined
    const encoded = token.slice(0, dotIndex)
    const providedMac = token.slice(dotIndex + 1)
    if (providedMac.length === 0) return undefined

    const expectedMacBuf = createHmac('sha256', this.signingKey).update(encoded, 'utf8').digest()
    let providedMacBuf: Buffer
    try {
      providedMacBuf = Buffer.from(providedMac, 'base64url')
    } catch {
      return undefined
    }
    if (providedMacBuf.byteLength !== expectedMacBuf.byteLength) return undefined
    if (!timingSafeEqual(providedMacBuf, expectedMacBuf)) return undefined

    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    } catch {
      return undefined
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const p = parsed as Partial<SignedNodeTokenPayload>
    if (
      p.v !== 1
      || p.k !== expectedKind
      || p.n !== expectedNodeId
      || typeof p.e !== 'string'
      || p.e.length === 0
      || typeof p.s !== 'string'
      || p.s.length === 0
      || typeof p.x !== 'number'
      || !Number.isFinite(p.x)
      || typeof p.t !== 'number'
      || !Number.isFinite(p.t)
    ) {
      return undefined
    }
    if (p.t <= nowMs || p.x * 1_000 <= nowMs) return undefined
    return p as SignedNodeTokenPayload
  }

  private pruneConsumed(nowMs: number): void {
    for (const [jti, expMs] of this.consumedTickets) {
      if (expMs <= nowMs) {
        this.consumedTickets.delete(jti)
      }
    }
    while (this.consumedTickets.size >= MAX_CONSUMED_TICKETS) {
      const oldest = this.consumedTickets.keys().next().value
      if (oldest === undefined) break
      this.consumedTickets.delete(oldest)
    }
  }

  public issueTicket(nodeId: string, principal: HubHumanPrincipal): string {
    const nowMs = this.now()
    const expMs = Math.min(principal.expiresAt * 1_000, nowMs + TICKET_TTL_MS)
    const jti = randomBytes(16).toString('base64url')
    return this.signPayload({
      v: 1,
      k: 'ticket',
      n: nodeId,
      e: principal.email,
      s: principal.subject,
      x: principal.expiresAt,
      t: expMs,
      j: jti,
    })
  }

  public consumeTicket(token: string, expectedNodeId: string): HubHumanPrincipal | undefined {
    const nowMs = this.now()
    const payload = this.verifyPayload(token, 'ticket', expectedNodeId, nowMs)
    if (payload === undefined || typeof payload.j !== 'string' || payload.j.length === 0) {
      return undefined
    }
    this.pruneConsumed(nowMs)
    if (this.consumedTickets.has(payload.j)) {
      return undefined
    }
    this.consumedTickets.set(payload.j, payload.t)
    return {
      kind: 'human',
      email: payload.e,
      subject: payload.s,
      expiresAt: payload.x,
    }
  }

  public issueSessionSetCookie(nodeId: string, principal: HubHumanPrincipal): string {
    const nowMs = this.now()
    const expMs = Math.min(principal.expiresAt * 1_000, nowMs + MAX_SESSION_TTL_MS)
    const maxAgeSec = Math.max(1, Math.floor((expMs - nowMs) / 1_000))
    const token = this.signPayload({
      v: 1,
      k: 'session',
      n: nodeId,
      e: principal.email,
      s: principal.subject,
      x: principal.expiresAt,
      t: expMs,
    })
    const secureAttr = this.isHttps ? '; Secure' : ''
    return `${this.cookieName}=${token}; Path=/; Max-Age=${String(maxAgeSec)}; HttpOnly; SameSite=Lax${secureAttr}`
  }

  public verifySession(headers: HubRequestHeaders, expectedNodeId: string): HubHumanPrincipal | undefined {
    const rawCookie = headers.cookie
    if (rawCookie === undefined) return undefined
    const parts = Array.isArray(rawCookie) ? rawCookie : [rawCookie]
    const nowMs = this.now()
    for (const part of parts) {
      for (const pair of part.split(';')) {
        const trimmed = pair.trim()
        const eqIdx = trimmed.indexOf('=')
        if (eqIdx <= 0) continue
        const name = trimmed.slice(0, eqIdx).trim()
        if (name !== this.cookieName) continue
        const value = trimmed.slice(eqIdx + 1).trim()
        const payload = this.verifyPayload(value, 'session', expectedNodeId, nowMs)
        if (payload !== undefined) {
          return {
            kind: 'human',
            email: payload.e,
            subject: payload.s,
            expiresAt: payload.x,
          }
        }
      }
    }
    return undefined
  }
}
