import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { beforeAll, describe, expect, it } from 'vitest'
import { CloudflareAccessVerifier, HubAuthError, HubOriginGuard } from '../src/auth.ts'

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey']

const issuer = 'https://example.cloudflareaccess.com'
const audience = 'application-audience-tag'
let keyResolver: ReturnType<typeof createLocalJWKSet>
let privateKey: SigningKey
let otherPrivateKey: SigningKey

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true })
  privateKey = pair.privateKey
  const publicJwk = await exportJWK(pair.publicKey)
  keyResolver = createLocalJWKSet({ keys: [{ ...publicJwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] })

  const otherPair = await generateKeyPair('RS256', { extractable: true })
  otherPrivateKey = otherPair.privateKey
})

async function makeToken(
  claims: Record<string, unknown>,
  overrides: { issuer?: string; audience?: string; expOffset?: number; key?: SigningKey } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1_000)
  return new SignJWT({ type: 'app', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })
    .setIssuedAt(now)
    .setNotBefore(now - 1)
    .setExpirationTime(now + (overrides.expOffset ?? 60))
    .setIssuer(overrides.issuer ?? issuer)
    .setAudience(overrides.audience ?? audience)
    .sign(overrides.key ?? privateKey)
}

function makeVerifier(): CloudflareAccessVerifier {
  return new CloudflareAccessVerifier({
    teamDomain: 'Example.CloudflareAccess.com',
    audience,
    operatorEmails: ['Operator@Example.com'],
    keyResolver,
  })
}

describe('CloudflareAccessVerifier', () => {
  it('validates constructor settings', () => {
    expect(
      () =>
        new CloudflareAccessVerifier({
          teamDomain: 'not-cf.example.com',
          audience,
          operatorEmails: ['op@example.com'],
          keyResolver,
        }),
    ).toThrow(/cloudflareaccess\.com/)

    expect(
      () =>
        new CloudflareAccessVerifier({
          teamDomain: 'example.cloudflareaccess.com',
          audience: '   ',
          operatorEmails: ['op@example.com'],
          keyResolver,
        }),
    ).toThrow(/audience/)

    expect(
      () =>
        new CloudflareAccessVerifier({
          teamDomain: 'example.cloudflareaccess.com',
          audience,
          operatorEmails: [],
          keyResolver,
        }),
    ).toThrow(/operator email/)
  })

  it('accepts an allowlisted human email and service token', async () => {
    const verifier = makeVerifier()
    const humanJwt = await makeToken({ email: 'operator@example.com', sub: 'human-sub-1' })
    await expect(verifier.verifyHuman({ 'Cf-Access-Jwt-Assertion': humanJwt })).resolves.toMatchObject({
      kind: 'human',
      email: 'operator@example.com',
      subject: 'human-sub-1',
    })

    const serviceJwt = await makeToken({ common_name: 'ci-token.access', sub: '' })
    await expect(verifier.verifyService({ 'cf-access-jwt-assertion': serviceJwt })).resolves.toMatchObject({
      kind: 'service',
      commonName: 'ci-token.access',
    })
  })

  it('rejects missing, invalid, expired, wrong-type, wrong-key, and non-allowlisted tokens', async () => {
    const verifier = makeVerifier()

    await expect(verifier.verifyHuman({})).rejects.toEqual(expect.objectContaining({ code: 'missing' }))
    await expect(verifier.verifyHuman({ 'cf-access-jwt-assertion': '   ' })).rejects.toEqual(
      expect.objectContaining({ code: 'missing' }),
    )

    const wrongAud = await makeToken({ email: 'operator@example.com', sub: 's' }, { audience: 'wrong' })
    await expect(verifier.verifyHuman({ 'cf-access-jwt-assertion': wrongAud })).rejects.toEqual(
      expect.objectContaining({ code: 'invalid' }),
    )

    const wrongIss = await makeToken(
      { email: 'operator@example.com', sub: 's' },
      { issuer: 'https://other.cloudflareaccess.com' },
    )
    await expect(verifier.verifyHuman({ 'cf-access-jwt-assertion': wrongIss })).rejects.toEqual(
      expect.objectContaining({ code: 'invalid' }),
    )

    const expired = await makeToken({ email: 'operator@example.com', sub: 's' }, { expOffset: -30 })
    await expect(verifier.verifyHuman({ 'cf-access-jwt-assertion': expired })).rejects.toEqual(
      expect.objectContaining({ code: 'invalid' }),
    )

    const wrongType = await makeToken({ email: 'operator@example.com', sub: 's', type: 'org' })
    await expect(verifier.verifyHuman({ 'cf-access-jwt-assertion': wrongType })).rejects.toEqual(
      expect.objectContaining({ code: 'invalid' }),
    )

    const wrongSig = await makeToken({ email: 'operator@example.com', sub: 's' }, { key: otherPrivateKey })
    await expect(verifier.verifyHuman({ 'cf-access-jwt-assertion': wrongSig })).rejects.toEqual(
      expect.objectContaining({ code: 'invalid' }),
    )

    const unauthorized = await makeToken({ email: 'intruder@example.com', sub: 's' })
    await expect(verifier.verifyHuman({ 'cf-access-jwt-assertion': unauthorized })).rejects.toEqual(
      expect.objectContaining({ code: 'forbidden' }),
    )
  })

  it('prevents cross-use of human and service tokens', async () => {
    const verifier = makeVerifier()
    const humanJwt = await makeToken({ email: 'operator@example.com', sub: 's' })
    await expect(verifier.verifyService({ 'cf-access-jwt-assertion': humanJwt })).rejects.toBeInstanceOf(HubAuthError)

    const serviceJwt = await makeToken({ common_name: 'svc.access', sub: '' })
    await expect(verifier.verifyHuman({ 'cf-access-jwt-assertion': serviceJwt })).rejects.toBeInstanceOf(HubAuthError)
  })
})

describe('HubOriginGuard', () => {
  it('requires at least 32 non-whitespace characters and a valid header name', () => {
    expect(() => new HubOriginGuard('short')).toThrow(/32/)
    expect(() => new HubOriginGuard(' '.repeat(40))).toThrow(/32/)
    expect(() => new HubOriginGuard('a'.repeat(32), 'bad header')).toThrow(/header/)
  })

  it('validates the configured origin secret header case-insensitively', () => {
    const secret = 'correct-origin-secret-with-32-characters'
    const guard = new HubOriginGuard(secret, 'X-Custom-Origin-Secret')

    expect(guard.headerName).toBe('x-custom-origin-secret')
    expect(guard.permits({})).toBe(false)
    expect(guard.permits({ 'x-custom-origin-secret': '' })).toBe(false)
    expect(guard.permits({ 'x-custom-origin-secret': 'wrong-origin-secret-with-32-characters!' })).toBe(false)
    expect(guard.permits({ 'X-Custom-Origin-Secret': secret })).toBe(true)
    expect(guard.permits({ 'x-custom-origin-secret': [secret] })).toBe(true)
  })
})
