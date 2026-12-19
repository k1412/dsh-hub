import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadHubConfig, loadRuntimeConfig, NodeRegistry, parseNodesDocument } from '../src/config.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-config-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const validSecret = 'super-secret-origin-key-at-least-32-chars'
const baseProdEnv = {
  DSH_HUB_PUBLIC_URL: 'https://hub.example.com',
  DSH_HUB_CF_TEAM_DOMAIN: 'example.cloudflareaccess.com',
  DSH_HUB_CF_AUDIENCE: 'aud-123',
  DSH_HUB_OPERATOR_EMAILS: 'operator@example.com',
  DSH_HUB_ORIGIN_SECRET: validSecret,
}

describe('parseNodesDocument', () => {
  it('parses valid YAML and JSON node documents including empty node lists', () => {
    const yamlNodes = parseNodesDocument(
      `
nodes:
  - id: home
    name: Home Workstation
    upstream: http://100.64.0.10:3081/
    description: Desktop workstation
    probePath: /health
  - id: nas-1
    name: Storage NAS
    upstream: https://100.64.0.20:8443
`,
      'yaml',
    )
    expect(yamlNodes).toHaveLength(2)
    expect(yamlNodes[0]).toMatchObject({
      id: 'home',
      name: 'Home Workstation',
      description: 'Desktop workstation',
      probePath: '/health',
    })
    expect(yamlNodes[0]?.upstream.origin).toBe('http://100.64.0.10:3081')
    expect(yamlNodes[1]?.probePath).toBe('/')
    expect(yamlNodes[1]?.description).toBeUndefined()

    expect(parseNodesDocument('nodes: []\n', 'yaml')).toEqual([])
    expect(parseNodesDocument('{"nodes":[]}', 'json')).toEqual([])
  })

  it('rejects malformed documents, duplicate ids, invalid labels, and unsafe upstreams', () => {
    expect(() => parseNodesDocument('', 'yaml')).toThrow(/nodes/)
    expect(() => parseNodesDocument('nodes: {}', 'yaml')).toThrow(/nodes/)

    expect(() =>
      parseNodesDocument(
        `
nodes:
  - id: Bad_Id
    name: Bad
    upstream: http://100.64.0.10:3081
`,
        'yaml',
      ),
    ).toThrow(/id/)

    expect(() =>
      parseNodesDocument(
        `
nodes:
  - id: dup
    name: One
    upstream: http://100.64.0.10:3081
  - id: dup
    name: Two
    upstream: http://100.64.0.11:3081
`,
        'yaml',
      ),
    ).toThrow(/Duplicate/)

    for (const badUpstream of [
      'ftp://100.64.0.10:21',
      'http://user:pass@100.64.0.10:3081',
      'http://100.64.0.10:3081/subpath',
      'http://100.64.0.10:3081/?q=1',
      'http://100.64.0.10:3081/#frag',
    ]) {
      expect(() =>
        parseNodesDocument(
          JSON.stringify({ nodes: [{ id: 'n1', name: 'Node 1', upstream: badUpstream }] }),
          'json',
        ),
      ).toThrow(/upstream/)
    }

    expect(() =>
      parseNodesDocument(
        JSON.stringify({
          nodes: [{ id: 'n1', name: 'Node 1', upstream: 'http://100.64.0.10:3081', probePath: 'no-slash' }],
        }),
        'json',
      ),
    ).toThrow(/probePath/)
  })
})

describe('loadRuntimeConfig', () => {
  it('loads valid production settings and enforces fail-closed security defaults', async () => {
    const cfg = await loadRuntimeConfig(baseProdEnv)
    expect(cfg.port).toBe(8080)
    expect(cfg.host).toBe('0.0.0.0')
    expect(cfg.publicUrl.origin).toBe('https://hub.example.com')
    expect(cfg.originSecret).toBe(validSecret)
    expect(cfg.originSecretHeader).toBe('x-dsh-origin-secret')
    expect(cfg.cloudflareAccess).toEqual({
      teamDomain: 'example.cloudflareaccess.com',
      audience: 'aud-123',
      operatorEmails: ['operator@example.com'],
    })

    // Empty or short DSH_HUB_ORIGIN_SECRET defined in env MUST throw
    await expect(loadRuntimeConfig({ ...baseProdEnv, DSH_HUB_ORIGIN_SECRET: '' })).rejects.toThrow(/32/)
    await expect(loadRuntimeConfig({ ...baseProdEnv, DSH_HUB_ORIGIN_SECRET: '   ' })).rejects.toThrow(/32/)
    await expect(loadRuntimeConfig({ ...baseProdEnv, DSH_HUB_ORIGIN_SECRET: 'too-short' })).rejects.toThrow(/32/)

    // Non-loopback host with CF Access requires origin secret unless explicitly allowed
    const withoutOrigin = {
      DSH_HUB_PUBLIC_URL: 'https://hub.example.com',
      DSH_HUB_CF_TEAM_DOMAIN: 'example.cloudflareaccess.com',
      DSH_HUB_CF_AUDIENCE: 'aud-123',
      DSH_HUB_OPERATOR_EMAILS: 'operator@example.com',
    }
    await expect(loadRuntimeConfig(withoutOrigin)).rejects.toThrow(/DSH_HUB_ORIGIN_SECRET/)
    await expect(loadRuntimeConfig({ ...withoutOrigin, DSH_HUB_HOST: '127.0.0.1' })).resolves.toBeDefined()
    await expect(
      loadRuntimeConfig({ ...withoutOrigin, DSH_HUB_ALLOW_NO_ORIGIN_SECRET: '1' }),
    ).resolves.toBeDefined()

    // Partial CF Access config MUST throw
    await expect(
      loadRuntimeConfig({
        DSH_HUB_PUBLIC_URL: 'https://hub.example.com',
        DSH_HUB_CF_TEAM_DOMAIN: 'example.cloudflareaccess.com',
        DSH_HUB_ORIGIN_SECRET: validSecret,
      }),
    ).rejects.toThrow(/Cloudflare Access/)

    // Unauthenticated mode requires explicit opt-in
    await expect(loadRuntimeConfig({})).rejects.toThrow(/DSH_HUB_PUBLIC_URL|Cloudflare Access/)
    await expect(
      loadRuntimeConfig({ DSH_HUB_PUBLIC_URL: 'https://hub.example.com' }),
    ).rejects.toThrow(/DSH_HUB_ALLOW_UNAUTHENTICATED_DEV/)

    const devCfg = await loadRuntimeConfig({ DSH_HUB_ALLOW_UNAUTHENTICATED_DEV: '1', PORT: '9090' })
    expect(devCfg.publicUrl.origin).toBe('http://127.0.0.1:9090')
    expect(devCfg.cloudflareAccess).toBeUndefined()
  })

  it('loads and validates DSH_HUB_AUTH_FILE with env overrides', async () => {
    const dir = await makeTempDir()
    const authPath = join(dir, 'auth.json')
    await writeFile(
      authPath,
      JSON.stringify({
        teamDomain: 'file-team.cloudflareaccess.com',
        audience: 'file-aud',
        operatorEmails: ['a@example.com', 'b@example.com'],
        originSecret: validSecret,
      }),
    )

    const cfg = await loadRuntimeConfig({
      DSH_HUB_PUBLIC_URL: 'https://hub.example.com',
      DSH_HUB_AUTH_FILE: authPath,
      DSH_HUB_CF_TEAM_DOMAIN: '',
      DSH_HUB_CF_AUDIENCE: 'override-aud',
      DSH_HUB_ORIGIN_SECRET_HEADER: 'X-Edge-Secret',
    })
    expect(cfg.cloudflareAccess).toEqual({
      teamDomain: 'file-team.cloudflareaccess.com',
      audience: 'override-aud',
      operatorEmails: ['a@example.com', 'b@example.com'],
    })
    expect(cfg.originSecret).toBe(validSecret)
    expect(cfg.originSecretHeader).toBe('x-edge-secret')

    const badAuthPath = join(dir, 'bad-auth.json')
    await writeFile(badAuthPath, JSON.stringify({ originSecret: 'short' }))
    await expect(
      loadRuntimeConfig({
        DSH_HUB_PUBLIC_URL: 'https://hub.example.com',
        DSH_HUB_AUTH_FILE: badAuthPath,
        DSH_HUB_ALLOW_UNAUTHENTICATED_DEV: '1',
      }),
    ).rejects.toThrow(/32/)
  })
})

describe('NodeRegistry hot reload', () => {
  it('supports DSH_HUB_NODES_JSON precedence and throttled fail-safe mtime+size reload', async () => {
    const dir = await makeTempDir()
    const yamlPath = join(dir, 'nodes.yaml')
    await writeFile(
      yamlPath,
      `
nodes:
  - id: home
    name: Home
    upstream: http://100.64.0.10:3081
`,
    )

    const loadedInline = await loadHubConfig({
      env: {
        DSH_HUB_ALLOW_UNAUTHENTICATED_DEV: '1',
        DSH_HUB_CONFIG: yamlPath,
        DSH_HUB_NODES_JSON: JSON.stringify({
          nodes: [{ id: 'inline', name: 'Inline', upstream: 'http://100.64.0.99:3081' }],
        }),
      },
    })
    expect((await loadedInline.registry.getNodes()).map(n => n.id)).toEqual(['inline'])

    let fakeNow = 10_000
    const warnings: string[] = []
    const registry = await NodeRegistry.load({
      configPath: yamlPath,
      reloadThrottleMs: 2_000,
      now: () => fakeNow,
      onWarn: msg => warnings.push(msg),
    })

    let changedCount = 0
    registry.onNodesChanged(() => {
      changedCount += 1
    })

    // Write valid change, but still inside 2000ms throttle window -> not reloaded yet
    await writeFile(
      yamlPath,
      `
nodes:
  - id: home
    name: Home
    upstream: http://100.64.0.10:3081
  - id: nas
    name: NAS
    upstream: http://100.64.0.20:3081
`,
    )
    const futureTime = new Date(Date.now() + 5_000)
    await utimes(yamlPath, futureTime, futureTime)

    fakeNow += 500
    expect((await registry.getNodes()).map(n => n.id)).toEqual(['home'])
    expect(changedCount).toBe(0)

    // Advance past 2000ms throttle and trigger concurrent checks (coalesced via reloadPromise)
    fakeNow += 2_000
    const [a, b, c] = await Promise.all([registry.getNodes(), registry.getNodes(), registry.findNode('nas')])
    expect(a.map(n => n.id)).toEqual(['home', 'nas'])
    expect(b.map(n => n.id)).toEqual(['home', 'nas'])
    expect(c?.id).toBe('nas')
    expect(changedCount).toBe(1)

    // Invalid edit keeps last valid nodes and emits a warning
    await writeFile(yamlPath, 'nodes:\n  - id: INVALID_ID\n    name: Bad\n    upstream: nope\n')
    const laterTime = new Date(Date.now() + 10_000)
    await utimes(yamlPath, laterTime, laterTime)
    fakeNow += 2_500

    expect((await registry.getNodes()).map(n => n.id)).toEqual(['home', 'nas'])
    expect(warnings.length).toBe(1)
    expect(changedCount).toBe(1)
  })
})
