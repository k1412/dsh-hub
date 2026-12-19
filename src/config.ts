/** Environment, auth-file, and hot-reloaded static node configuration. */

import { readFile, stat } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { CORE_SCHEMA, load as loadYaml } from 'js-yaml'
import type { CloudflareAccessConfig } from './auth.ts'

const NODE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const HEADER_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/
const TEAM_DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.cloudflareaccess\.com$/

export interface NodeConfig {
  readonly id: string
  readonly name: string
  readonly upstream: URL
  readonly description?: string
  readonly probePath: string
}

export interface HubRuntimeConfig {
  readonly port: number
  readonly host: string
  readonly publicUrl: URL
  readonly originSecret?: string
  readonly originSecretHeader: string
  readonly cloudflareAccess?: CloudflareAccessConfig
  readonly probeTimeoutMs: number
  readonly probeCacheMs: number
  readonly proxyConnectTimeoutMs: number
  readonly proxyHeaderTimeoutMs: number
}

export interface LoadedHubConfig {
  readonly runtime: HubRuntimeConfig
  readonly registry: NodeRegistry
}

export interface NodeRegistryOptions {
  configPath?: string | undefined
  inlineNodesJson?: string | undefined
  reloadThrottleMs?: number | undefined
  now?: (() => number) | undefined
  onWarn?: ((message: string, error?: unknown) => void) | undefined
}

export interface LoadHubConfigOptions {
  env?: Readonly<Record<string, string | undefined>> | undefined
  reloadThrottleMs?: number | undefined
  now?: (() => number) | undefined
  onWarn?: ((message: string, error?: unknown) => void) | undefined
}

interface AuthFilePayload {
  teamDomain?: unknown
  audience?: unknown
  operatorEmails?: unknown
  originSecret?: unknown
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateHttpOriginUrl(raw: string, label: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${label} must be a valid URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label} must use http: or https: protocol`)
  }
  if (url.hostname.length === 0) {
    throw new Error(`${label} must include a hostname`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error(`${label} must not embed credentials`)
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error(`${label} must not include query parameters or hash fragments`)
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error(`${label} must have root path "/"`)
  }
  return new URL(url.origin)
}

/**
 * Parse and validate a YAML or JSON nodes configuration document.
 */
export function parseNodesDocument(raw: string, format: 'yaml' | 'json'): readonly NodeConfig[] {
  let parsed: unknown
  try {
    parsed = format === 'json'
      ? JSON.parse(raw)
      : loadYaml(raw, { schema: CORE_SCHEMA })
  } catch (error) {
    throw new Error(`Failed to parse ${format.toUpperCase()} node config: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (!isPlainObject(parsed)) {
    throw new Error('Node config must be a mapping/object with a "nodes" array')
  }
  if (!Array.isArray(parsed.nodes)) {
    throw new Error('Node config must define a "nodes" array')
  }

  const seenIds = new Set<string>()
  const nodes: NodeConfig[] = []

  for (let index = 0; index < parsed.nodes.length; index += 1) {
    const entry = parsed.nodes[index]
    const prefix = `nodes[${String(index)}]`
    if (!isPlainObject(entry)) {
      throw new Error(`${prefix} must be an object`)
    }

    if (typeof entry.id !== 'string' || !NODE_ID_PATTERN.test(entry.id)) {
      throw new Error(`${prefix}.id must be a valid lowercase DNS label`)
    }
    if (seenIds.has(entry.id)) {
      throw new Error(`Duplicate node id "${entry.id}"`)
    }
    seenIds.add(entry.id)

    if (typeof entry.name !== 'string') {
      throw new Error(`${prefix}.name must be a string`)
    }
    const name = entry.name.trim()
    if (name.length === 0 || name.length > 80) {
      throw new Error(`${prefix}.name must be 1..80 non-whitespace characters`)
    }

    if (typeof entry.upstream !== 'string' || entry.upstream.trim().length === 0) {
      throw new Error(`${prefix}.upstream must be a URL string`)
    }
    const upstream = validateHttpOriginUrl(entry.upstream.trim(), `${prefix}.upstream`)

    let description: string | undefined
    if (entry.description !== undefined) {
      if (typeof entry.description !== 'string') {
        throw new Error(`${prefix}.description must be a string`)
      }
      const trimmedDesc = entry.description.trim()
      if (trimmedDesc.length > 200) {
        throw new Error(`${prefix}.description must be at most 200 characters`)
      }
      if (trimmedDesc.length > 0) {
        description = trimmedDesc
      }
    }

    let probePath = '/'
    if (entry.probePath !== undefined) {
      if (typeof entry.probePath !== 'string') {
        throw new Error(`${prefix}.probePath must be a string`)
      }
      if (
        !entry.probePath.startsWith('/')
        || entry.probePath.startsWith('//')
        || entry.probePath.startsWith('/\\')
        || entry.probePath.includes('\\')
        || /\s/.test(entry.probePath)
        || [...entry.probePath].some(ch => {
          const code = ch.charCodeAt(0)
          return code < 0x20 || code === 0x7f
        })
      ) {
        throw new Error(`${prefix}.probePath must start with single "/" and contain no backslashes, whitespace, or control characters`)
      }
      let resolvedProbe: URL
      try {
        resolvedProbe = new URL(entry.probePath, 'http://probe.invalid')
      } catch {
        throw new Error(`${prefix}.probePath must be a valid relative path`)
      }
      if (resolvedProbe.origin !== 'http://probe.invalid') {
        throw new Error(`${prefix}.probePath must not override upstream authority`)
      }
      probePath = entry.probePath
    }

    nodes.push({
      id: entry.id,
      name,
      upstream,
      probePath,
      ...(description !== undefined ? { description } : {}),
    })
  }

  return nodes
}

function detectFormat(filePath: string): 'yaml' | 'json' {
  return extname(filePath).toLowerCase() === '.json' ? 'json' : 'yaml'
}

function hasTopologyChanged(prev: readonly NodeConfig[], next: readonly NodeConfig[]): boolean {
  if (prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]
    const b = next[i]
    if (a === undefined || b === undefined) return true
    if (a.id !== b.id || a.upstream.href !== b.upstream.href || a.probePath !== b.probePath) {
      return true
    }
  }
  return false
}

export type NodesChangedListener = (nodes: readonly NodeConfig[], topologyVersion: number) => void

/**
 * In-memory node directory backed by either static inline JSON or a throttled mtime+size hot-reloaded file.
 */
export class NodeRegistry {
  private nodes: readonly NodeConfig[]
  private nodesById: ReadonlyMap<string, NodeConfig>
  private readonly configPath: string | undefined
  private readonly isStatic: boolean
  private readonly reloadThrottleMs: number
  private readonly now: () => number
  private readonly onWarn: (message: string, error?: unknown) => void
  private readonly listeners = new Set<NodesChangedListener>()

  private lastMtimeMs: number
  private lastSize: number
  private lastCheckedAt: number
  private version = 1
  private reloadPromise: Promise<void> | null = null

  private constructor(params: {
    nodes: readonly NodeConfig[]
    configPath?: string | undefined
    isStatic: boolean
    reloadThrottleMs: number
    now: () => number
    onWarn: (message: string, error?: unknown) => void
    lastMtimeMs: number
    lastSize: number
    lastCheckedAt: number
  }) {
    this.nodes = params.nodes
    this.nodesById = new Map(params.nodes.map(node => [node.id, node]))
    this.configPath = params.configPath
    this.isStatic = params.isStatic
    this.reloadThrottleMs = params.reloadThrottleMs
    this.now = params.now
    this.onWarn = params.onWarn
    this.lastMtimeMs = params.lastMtimeMs
    this.lastSize = params.lastSize
    this.lastCheckedAt = params.lastCheckedAt
  }

  public static async load(options: NodeRegistryOptions = {}): Promise<NodeRegistry> {
    const now = options.now ?? (() => Date.now())
    const reloadThrottleMs = options.reloadThrottleMs ?? 2_000
    const onWarn = options.onWarn ?? ((message: string, error?: unknown) => {
      console.warn(message, error instanceof Error ? error.message : error ?? '')
    })

    const inline = options.inlineNodesJson
    if (inline !== undefined && inline.trim().length > 0) {
      const nodes = parseNodesDocument(inline, 'json')
      return new NodeRegistry({
        nodes,
        isStatic: true,
        reloadThrottleMs,
        now,
        onWarn,
        lastMtimeMs: 0,
        lastSize: 0,
        lastCheckedAt: now(),
      })
    }

    const configPath = resolve(options.configPath ?? './nodes.yaml')
    const [info, content] = await Promise.all([
      stat(configPath),
      readFile(configPath, 'utf8'),
    ])
    const nodes = parseNodesDocument(content, detectFormat(configPath))
    return new NodeRegistry({
      nodes,
      configPath,
      isStatic: false,
      reloadThrottleMs,
      now,
      onWarn,
      lastMtimeMs: info.mtimeMs,
      lastSize: info.size,
      lastCheckedAt: now(),
    })
  }

  public get topologyVersion(): number {
    return this.version
  }

  public peekNodes(): readonly NodeConfig[] {
    return this.nodes
  }

  public onNodesChanged(listener: NodesChangedListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  public async getNodes(): Promise<readonly NodeConfig[]> {
    await this.ensureFresh()
    return this.nodes
  }

  public async findNode(id: string): Promise<NodeConfig | undefined> {
    await this.ensureFresh()
    return this.nodesById.get(id)
  }

  public async ensureFresh(): Promise<void> {
    if (this.isStatic || this.configPath === undefined) return
    if (this.reloadPromise !== null) {
      return this.reloadPromise
    }
    const elapsed = this.now() - this.lastCheckedAt
    if (elapsed < this.reloadThrottleMs) {
      return
    }

    const promise = this.checkAndReload(this.configPath).finally(() => {
      this.reloadPromise = null
    })
    this.reloadPromise = promise
    return promise
  }

  private async checkAndReload(configPath: string): Promise<void> {
    this.lastCheckedAt = this.now()
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(configPath)
    } catch (error) {
      this.onWarn(`Failed to stat node config "${configPath}"; keeping last valid nodes`, error)
      return
    }

    if (info.mtimeMs === this.lastMtimeMs && info.size === this.lastSize) {
      return
    }

    let content: string
    let nextNodes: readonly NodeConfig[]
    try {
      content = await readFile(configPath, 'utf8')
      nextNodes = parseNodesDocument(content, detectFormat(configPath))
    } catch (error) {
      this.onWarn(`Failed to reload node config "${configPath}"; keeping last valid nodes`, error)
      return
    }

    const changed = hasTopologyChanged(this.nodes, nextNodes)
    this.nodes = nextNodes
    this.nodesById = new Map(nextNodes.map(node => [node.id, node]))
    this.lastMtimeMs = info.mtimeMs
    this.lastSize = info.size

    if (changed) {
      this.version += 1
      for (const listener of this.listeners) {
        try {
          listener(this.nodes, this.version)
        } catch (error) {
          this.onWarn('Node change listener threw an error', error)
        }
      }
    }
  }
}

function parseIntSetting(
  raw: string | undefined,
  defaultValue: number,
  name: string,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return defaultValue
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer between ${String(min)} and ${String(max)}`)
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${String(min)} and ${String(max)}`)
  }
  return value
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return (
    normalized === 'localhost'
    || normalized === '::1'
    || normalized === '[::1]'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)
  )
}

function parseOperatorEmails(raw: unknown, sourceLabel: string): string[] | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === 'string') {
    if (raw.trim() === '') return undefined
    const items = raw.split(',').map(part => part.trim().toLowerCase())
    if (items.length === 0 || items.some(item => item.length === 0 || !item.includes('@'))) {
      throw new Error(`${sourceLabel} must contain valid comma-separated email addresses`)
    }
    return items
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return undefined
    const items = raw.map(item => {
      if (typeof item !== 'string') {
        throw new Error(`${sourceLabel} entries must be strings`)
      }
      return item.trim().toLowerCase()
    })
    if (items.some(item => item.length === 0 || !item.includes('@'))) {
      throw new Error(`${sourceLabel} must contain valid email addresses`)
    }
    return items
  }
  throw new Error(`${sourceLabel} must be an array of emails or comma-separated string`)
}

async function readAuthFile(filePath: string): Promise<AuthFilePayload> {
  let content: string
  try {
    content = await readFile(filePath, 'utf8')
  } catch (error) {
    throw new Error(`Failed to read DSH_HUB_AUTH_FILE "${filePath}": ${error instanceof Error ? error.message : String(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (error) {
    throw new Error(`Failed to parse DSH_HUB_AUTH_FILE "${filePath}": ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isPlainObject(parsed)) {
    throw new Error('DSH_HUB_AUTH_FILE must contain a JSON object')
  }
  return parsed as AuthFilePayload
}

/**
 * Load and validate Hub runtime settings (env + optional DSH_HUB_AUTH_FILE) with fail-closed security defaults.
 */
export async function loadRuntimeConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<HubRuntimeConfig> {
  const port = parseIntSetting(env.PORT, 8080, 'PORT', 1, 65535)
  const host = nonEmpty(env.DSH_HUB_HOST) ?? '0.0.0.0'
  const allowUnauthenticatedDev = env.DSH_HUB_ALLOW_UNAUTHENTICATED_DEV === '1'
  const allowNoOriginSecret = env.DSH_HUB_ALLOW_NO_ORIGIN_SECRET === '1'

  const publicUrlRaw = nonEmpty(env.DSH_HUB_PUBLIC_URL)
  let publicUrl: URL
  if (publicUrlRaw !== undefined) {
    publicUrl = validateHttpOriginUrl(publicUrlRaw, 'DSH_HUB_PUBLIC_URL')
  } else if (allowUnauthenticatedDev) {
    publicUrl = new URL(`http://127.0.0.1:${String(port)}`)
  } else {
    throw new Error('DSH_HUB_PUBLIC_URL is required unless DSH_HUB_ALLOW_UNAUTHENTICATED_DEV=1')
  }

  const authFilePath = nonEmpty(env.DSH_HUB_AUTH_FILE)
  const authFile = authFilePath !== undefined ? await readAuthFile(authFilePath) : undefined

  if (authFile !== undefined) {
    if (authFile.teamDomain !== undefined && typeof authFile.teamDomain !== 'string') {
      throw new Error('DSH_HUB_AUTH_FILE.teamDomain must be a string')
    }
    if (authFile.audience !== undefined && typeof authFile.audience !== 'string') {
      throw new Error('DSH_HUB_AUTH_FILE.audience must be a string')
    }
    if (authFile.originSecret !== undefined) {
      if (typeof authFile.originSecret !== 'string' || authFile.originSecret.trim().length < 32) {
        throw new Error('DSH_HUB_AUTH_FILE.originSecret must contain at least 32 non-whitespace characters')
      }
    }
  }

  const envHasOriginSecret = Object.hasOwn(env, 'DSH_HUB_ORIGIN_SECRET') && env.DSH_HUB_ORIGIN_SECRET !== undefined
  let originSecret: string | undefined
  if (envHasOriginSecret) {
    const rawEnvSecret = env.DSH_HUB_ORIGIN_SECRET
    if (rawEnvSecret === undefined || rawEnvSecret.trim().length < 32) {
      throw new Error('DSH_HUB_ORIGIN_SECRET must contain at least 32 non-whitespace characters when defined')
    }
    originSecret = rawEnvSecret
  } else if (authFile?.originSecret !== undefined) {
    originSecret = authFile.originSecret as string
  }

  const originSecretHeader = (nonEmpty(env.DSH_HUB_ORIGIN_SECRET_HEADER) ?? 'x-dsh-origin-secret').toLowerCase()
  if (!HEADER_TOKEN_PATTERN.test(originSecretHeader)) {
    throw new Error('DSH_HUB_ORIGIN_SECRET_HEADER must be a valid HTTP header name')
  }

  const envTeamDomain = nonEmpty(env.DSH_HUB_CF_TEAM_DOMAIN)
  const envAudience = nonEmpty(env.DSH_HUB_CF_AUDIENCE)
  const envEmails = parseOperatorEmails(env.DSH_HUB_OPERATOR_EMAILS, 'DSH_HUB_OPERATOR_EMAILS')

  const fileTeamDomain = typeof authFile?.teamDomain === 'string' ? nonEmpty(authFile.teamDomain) : undefined
  const fileAudience = typeof authFile?.audience === 'string' ? nonEmpty(authFile.audience) : undefined
  const fileEmails = parseOperatorEmails(authFile?.operatorEmails, 'DSH_HUB_AUTH_FILE.operatorEmails')

  const teamDomain = envTeamDomain ?? fileTeamDomain
  const audience = envAudience ?? fileAudience
  const operatorEmails = envEmails ?? fileEmails

  const anyAccessField = teamDomain !== undefined || audience !== undefined || operatorEmails !== undefined
  let cloudflareAccess: CloudflareAccessConfig | undefined
  if (anyAccessField) {
    if (teamDomain === undefined || audience === undefined || operatorEmails === undefined) {
      throw new Error(
        'Cloudflare Access requires teamDomain (DSH_HUB_CF_TEAM_DOMAIN), audience (DSH_HUB_CF_AUDIENCE), and operatorEmails (DSH_HUB_OPERATOR_EMAILS) together',
      )
    }
    const normalizedDomain = teamDomain.toLowerCase()
    if (!TEAM_DOMAIN_PATTERN.test(normalizedDomain)) {
      throw new Error('Cloudflare Access team domain must be a cloudflareaccess.com hostname')
    }
    if (audience.length > 512) {
      throw new Error('Invalid Cloudflare Access audience')
    }
    cloudflareAccess = {
      teamDomain: normalizedDomain,
      audience,
      operatorEmails,
    }
  } else if (!allowUnauthenticatedDev) {
    throw new Error(
      'Cloudflare Access configuration is required unless DSH_HUB_ALLOW_UNAUTHENTICATED_DEV=1 is explicitly set',
    )
  }

  if (cloudflareAccess !== undefined && !isLoopbackHost(host) && originSecret === undefined && !allowNoOriginSecret) {
    throw new Error(
      'DSH_HUB_ORIGIN_SECRET is required when Cloudflare Access is enabled on a non-loopback host unless DSH_HUB_ALLOW_NO_ORIGIN_SECRET=1',
    )
  }

  const probeTimeoutMs = parseIntSetting(env.DSH_HUB_PROBE_TIMEOUT_MS, 1_500, 'DSH_HUB_PROBE_TIMEOUT_MS', 1, 600_000)
  const probeCacheMs = parseIntSetting(env.DSH_HUB_PROBE_CACHE_MS, 2_000, 'DSH_HUB_PROBE_CACHE_MS', 0, 600_000)
  const proxyConnectTimeoutMs = parseIntSetting(
    env.DSH_HUB_PROXY_CONNECT_TIMEOUT_MS,
    5_000,
    'DSH_HUB_PROXY_CONNECT_TIMEOUT_MS',
    1,
    600_000,
  )
  const proxyHeaderTimeoutMs = parseIntSetting(
    env.DSH_HUB_PROXY_HEADER_TIMEOUT_MS,
    30_000,
    'DSH_HUB_PROXY_HEADER_TIMEOUT_MS',
    1,
    600_000,
  )

  return {
    port,
    host,
    publicUrl,
    originSecretHeader,
    probeTimeoutMs,
    probeCacheMs,
    proxyConnectTimeoutMs,
    proxyHeaderTimeoutMs,
    ...(originSecret !== undefined ? { originSecret } : {}),
    ...(cloudflareAccess !== undefined ? { cloudflareAccess } : {}),
  }
}

/**
 * Load both validated Hub runtime settings and the hot-reloadable node registry.
 */
export async function loadHubConfig(options: LoadHubConfigOptions = {}): Promise<LoadedHubConfig> {
  const env = options.env ?? process.env
  const runtime = await loadRuntimeConfig(env)
  const registry = await NodeRegistry.load({
    configPath: nonEmpty(env.DSH_HUB_CONFIG) ?? './nodes.yaml',
    inlineNodesJson: env.DSH_HUB_NODES_JSON,
    reloadThrottleMs: options.reloadThrottleMs,
    now: options.now,
    onWarn: options.onWarn,
  })
  return { runtime, registry }
}
