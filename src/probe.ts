/** Concurrent bounded HTTP node prober with in-flight coalescing and short TTL caching. */

import http from 'node:http'
import https from 'node:https'
import { performance } from 'node:perf_hooks'
import type { NodeConfig, NodeRegistry } from './config.ts'

export type ProbeFailureReason = 'offline' | 'timeout' | 'http-5xx'

export interface NodeProbeStatus {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly online: boolean
  readonly httpStatus?: number
  readonly latencyMs: number
  readonly reason?: ProbeFailureReason
  readonly checkedAt: string
}

export interface NodeProberOptions {
  /** Either pass a NodeRegistry (auto-subscribes for cache invalidation) or a getNodes callback. */
  registry?: NodeRegistry | undefined
  getNodes?: (() => Promise<readonly NodeConfig[]> | readonly NodeConfig[]) | undefined
  rootHost: string
  probeTimeoutMs: number
  probeCacheMs: number
  concurrency?: number | undefined
  now?: (() => number) | undefined
}

interface ProbeCacheEntry {
  readonly at: number
  readonly generation: number
  readonly statuses: readonly NodeProbeStatus[]
}

interface RawHttpProbeOutcome {
  readonly statusCode?: number
  readonly failureReason?: ProbeFailureReason
}

function isTimeoutError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return true
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ETIMEDOUT' || code === 'ABORT_ERR') return true
  }
  return false
}

function executeHttpProbe(
  targetUrl: URL,
  method: 'HEAD' | 'GET',
  hostHeader: string,
  signal: AbortSignal,
): Promise<RawHttpProbeOutcome> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve({ failureReason: 'timeout' })
      return
    }

    const transport = targetUrl.protocol === 'https:' ? https : http
    let settled = false

    const finish = (outcome: RawHttpProbeOutcome): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve(outcome)
    }

    const req = transport.request(
      targetUrl,
      {
        method,
        agent: false,
        headers: {
          host: hostHeader,
          connection: 'close',
        },
      },
      res => {
        const statusCode = res.statusCode ?? 500
        res.destroy()
        finish({ statusCode })
      },
    )

    const onAbort = (): void => {
      req.destroy()
      finish({ failureReason: 'timeout' })
    }

    signal.addEventListener('abort', onAbort, { once: true })

    req.on('error', error => {
      finish({
        failureReason: isTimeoutError(error, signal) ? 'timeout' : 'offline',
      })
    })

    req.end()
  })
}

/**
 * Probe a single node using HEAD (falling back once to GET on 405) within probeTimeoutMs.
 * Never includes upstream IP or port in the returned status object.
 */
export async function probeSingleNode(
  node: NodeConfig,
  rootHost: string,
  probeTimeoutMs: number,
): Promise<NodeProbeStatus> {
  const baseInfo = {
    id: node.id,
    name: node.name,
    ...(node.description !== undefined ? { description: node.description } : {}),
  }

  let targetUrl: URL
  try {
    targetUrl = new URL(node.probePath, node.upstream)
  } catch {
    return {
      ...baseInfo,
      online: false,
      latencyMs: 0,
      reason: 'offline',
      checkedAt: new Date().toISOString(),
    }
  }

  if (
    !node.probePath.startsWith('/')
    || node.probePath.startsWith('//')
    || node.probePath.startsWith('/\\')
    || node.probePath.includes('\\')
    || targetUrl.origin !== node.upstream.origin
  ) {
    return {
      ...baseInfo,
      online: false,
      latencyMs: 0,
      reason: 'offline',
      checkedAt: new Date().toISOString(),
    }
  }

  const startedAt = performance.now()
  const hostHeader = `${node.id}.${rootHost}`
  const signal = AbortSignal.timeout(probeTimeoutMs)

  let outcome = await executeHttpProbe(targetUrl, 'HEAD', hostHeader, signal)
  if (outcome.statusCode === 405 && !signal.aborted) {
    outcome = await executeHttpProbe(targetUrl, 'GET', hostHeader, signal)
  }

  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt))
  const checkedAt = new Date().toISOString()
  const base = {
    ...baseInfo,
    latencyMs,
    checkedAt,
  }

  if (outcome.statusCode !== undefined) {
    if (outcome.statusCode < 500) {
      return {
        ...base,
        online: true,
        httpStatus: outcome.statusCode,
      }
    }
    return {
      ...base,
      online: false,
      httpStatus: outcome.statusCode,
      reason: 'http-5xx',
    }
  }

  return {
    ...base,
    online: false,
    reason: outcome.failureReason ?? 'offline',
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      const item = items[current]
      if (item === undefined) continue
      results[current] = await worker(item, current)
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}

/**
 * Bounded concurrent node prober with in-flight coalescing, short TTL cache,
 * and automatic invalidation on node configuration changes.
 */
export class NodeProber {
  private readonly getNodesFn: () => Promise<readonly NodeConfig[]> | readonly NodeConfig[]
  private readonly rootHost: string
  private readonly probeTimeoutMs: number
  private readonly probeCacheMs: number
  private readonly concurrency: number
  private readonly now: () => number
  private readonly unsubscribe: (() => void) | undefined

  private generation = 0
  private cache: ProbeCacheEntry | null = null
  private inFlight: { generation: number; promise: Promise<readonly NodeProbeStatus[]> } | null = null

  public constructor(options: NodeProberOptions) {
    if (options.registry === undefined && options.getNodes === undefined) {
      throw new Error('NodeProber requires either registry or getNodes')
    }
    this.getNodesFn = options.getNodes ?? (() => {
      const registry = options.registry
      if (registry === undefined) return []
      return registry.getNodes()
    })
    this.rootHost = options.rootHost
    this.probeTimeoutMs = options.probeTimeoutMs
    this.probeCacheMs = options.probeCacheMs
    this.concurrency = Math.max(1, options.concurrency ?? 8)
    this.now = options.now ?? (() => Date.now())

    this.unsubscribe = options.registry?.onNodesChanged(() => {
      this.invalidate()
    })
  }

  public invalidate(): void {
    this.generation += 1
    this.cache = null
  }

  public close(): void {
    this.unsubscribe?.()
  }

  public async probeAll(options: { refresh?: boolean | undefined } = {}): Promise<readonly NodeProbeStatus[]> {
    const nodes = await this.getNodesFn()
    const currentGen = this.generation

    if (
      !options.refresh
      && this.probeCacheMs > 0
      && this.cache !== null
      && this.cache.generation === currentGen
      && this.now() - this.cache.at < this.probeCacheMs
    ) {
      return this.cache.statuses
    }

    if (this.inFlight !== null && this.inFlight.generation === currentGen) {
      return this.inFlight.promise
    }

    const runGen = currentGen
    const promise = mapWithConcurrency(nodes, this.concurrency, node =>
      probeSingleNode(node, this.rootHost, this.probeTimeoutMs),
    )
      .then(statuses => {
        if (this.generation === runGen) {
          this.cache = {
            at: this.now(),
            generation: runGen,
            statuses,
          }
        }
        return statuses
      })
      .finally(() => {
        if (this.inFlight?.promise === promise) {
          this.inFlight = null
        }
      })

    this.inFlight = { generation: runGen, promise }
    return promise
  }
}
