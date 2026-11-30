import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { request as httpRequest } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  allowedOrigin,
  answerPreflight,
  checkResolveAccess,
  corsHeaders,
  defaultExtCorsDeps,
  extAuthRule,
  extOriginPolicy,
  EXT_CORS_PATHS,
  FORWARDING_HEADERS,
  hasForwardingHeader,
  isAllowedHost,
  isDirectLoopback,
  isExtensionRequest,
  isLoopbackHostHeader,
  preflightHeaders,
  registerExtAuthorize,
  TOKEN_HEADER,
} from '../src/ext-cors.ts'
import type { ExtCorsDeps, ExtOriginPolicy, ExtRequestFacts } from '../src/ext-cors.ts'
import { extensionIdFromPath } from '../src/launch-tool.ts'
import { createResolveHandler } from '../src/profile-resolve.ts'
import type { ResolveHandlerDeps } from '../src/profile-resolve.ts'

const EXT_ID = 'a'.repeat(32)
const ORIGIN = `chrome-extension://${EXT_ID}`
const TOKEN = 'secret-token'
const INSTALL_ID = '123e4567-e89b-42d3-a456-426614174000'

function deps(env: Record<string, string> = {}): ExtCorsDeps {
  return { env, extensionDir: () => '/ext', realpath: () => '/abs/ext' }
}

function policyWith(env: Record<string, string> = {}, bindHost?: string): ExtOriginPolicy {
  const base = extOriginPolicy(deps(env), bindHost)
  return { ...base, allowedOrigins: new Set([...base.allowedOrigins, ORIGIN]) }
}

function facts(over: Partial<ExtRequestFacts> & { path?: string; headers?: ExtRequestFacts['headers'] }): ExtRequestFacts {
  return {
    headers: over.headers ?? { origin: ORIGIN, host: '127.0.0.1:3080' },
    method: over.method,
    url: new URL(over.path ?? '/ext/profile/resolve', 'http://127.0.0.1:3080'),
    transport: over.transport ?? 'http',
  }
}

function fakeReq(headers: Record<string, string>, remote = '127.0.0.1', method = 'POST'): IncomingMessage {
  return Object.assign(Readable.from([]), { headers, method, socket: { remoteAddress: remote } }) as unknown as IncomingMessage
}

function fakeRes(): { res: ServerResponse; status(): number | undefined; headers(): Record<string, string> } {
  let status: number | undefined
  let headers: Record<string, string> = {}
  const res = {
    writeHead: (code: number, given: Record<string, string> = {}) => {
      status = code
      headers = Object.fromEntries(Object.entries(given).map(([key, value]) => [key.toLowerCase(), value]))
      return res
    },
    end: () => undefined,
  }
  return { res: res as unknown as ServerResponse, status: () => status, headers: () => headers }
}

describe('ext-cors', () => {
  it('allowlist has exactly two paths', () => {
    expect([...EXT_CORS_PATHS].sort()).toEqual(['/ext/bridge', '/ext/profile/resolve'])
  })

  it('derives allowed origin from extension dir', () => {
    const policy = extOriginPolicy(deps(), undefined)
    expect(policy.allowedOrigins.has(`chrome-extension://${extensionIdFromPath('/abs/ext')}`)).toBe(true)
  })

  it('adds env extension ids and ignores malformed ones', () => {
    const policy = extOriginPolicy(deps({ DSH_BROWSER_EXTENSION_IDS: `${EXT_ID},BAD` }), undefined)
    expect(policy.allowedOrigins.has(ORIGIN)).toBe(true)
    expect([...policy.allowedOrigins].some((origin) => origin.includes('BAD'))).toBe(false)
  })

  it('rejects other extension, moz-extension, null, https origins', () => {
    const policy = policyWith()
    expect(allowedOrigin(`chrome-extension://${'b'.repeat(32)}`, policy)).toBeUndefined()
    expect(allowedOrigin(`moz-extension://${EXT_ID}`, policy)).toBeUndefined()
    expect(allowedOrigin('null', policy)).toBeUndefined()
    expect(allowedOrigin('https://evil.test', policy)).toBeUndefined()
    expect(allowedOrigin(undefined, policy)).toBeUndefined()
    expect(allowedOrigin(ORIGIN, policy)).toBe(ORIGIN)
  })

  it('rejects prefix match', () => {
    expect(allowedOrigin(`${ORIGIN}x`, policyWith())).toBeUndefined()
  })

  it('host allowlist', () => {
    const policy = policyWith({ DSH_BROWSER_TRUSTED_HOSTS: 'iamdead.men' }, '10.0.0.5')
    expect(isAllowedHost('127.0.0.1:3080', policy)).toBe(true)
    expect(isAllowedHost('localhost:3080', policy)).toBe(true)
    expect(isAllowedHost('[::1]:3080', policy)).toBe(true)
    expect(isAllowedHost('evil.test', policy)).toBe(false)
    expect(isAllowedHost('iamdead.men', policy)).toBe(true)
    expect(isAllowedHost('10.0.0.5:3080', policy)).toBe(true)
    expect(isAllowedHost(undefined, policy)).toBe(false)
    expect(isAllowedHost('evil.test/127.0.0.1', policy)).toBe(false)
    expect(isLoopbackHostHeader('127.0.0.1:3080')).toBe(true)
    expect(isLoopbackHostHeader('127.0.0.1.evil.test')).toBe(false)
  })

  it('detects forwarding headers', () => {
    for (const name of FORWARDING_HEADERS) {
      expect(hasForwardingHeader({ [name]: 'x' })).toBe(true)
    }
    expect(hasForwardingHeader({ host: '127.0.0.1:3080' })).toBe(false)
    expect(isDirectLoopback({ host: '127.0.0.1:3080' })).toBe(true)
    expect(isDirectLoopback({ host: '127.0.0.1:3080', 'x-forwarded-for': '1.2.3.4' })).toBe(false)
    expect(isDirectLoopback({ host: 'iamdead.men' })).toBe(false)
  })

  it('extension request predicate per path and method', () => {
    const policy = policyWith()
    expect(isExtensionRequest(facts({ method: 'POST' }), policy)).toBe(true)
    expect(isExtensionRequest(facts({ method: 'OPTIONS' }), policy)).toBe(true)
    expect(isExtensionRequest(facts({ method: 'GET' }), policy)).toBe(false)
    expect(isExtensionRequest(facts({ method: 'GET', path: '/ext/bridge', transport: 'upgrade' }), policy)).toBe(true)
    expect(isExtensionRequest(facts({ method: 'GET', path: '/ext/bridge', transport: 'http' }), policy)).toBe(false)
    expect(isExtensionRequest(facts({ method: 'GET', path: '/ext/bridge-config', transport: 'upgrade' }), policy)).toBe(false)
    expect(isExtensionRequest(facts({ method: 'POST', path: '/api/x' }), policy)).toBe(false)
  })

  it('bridge upgrade with domain host or forwarding header stays required', () => {
    const policy = policyWith({ DSH_BROWSER_TRUSTED_HOSTS: 'iamdead.men' })
    const rule = extAuthRule(() => policy)
    const authorize = vi.fn()
    const handlers: Array<(request: ExtRequestFacts, policyName: string) => unknown> = []
    const ctx = { on: (_name: string, fn: (request: ExtRequestFacts, policyName: string) => unknown) => { handlers.push(fn); authorize(); return () => undefined } }
    registerExtAuthorize(ctx as never, () => policy)
    const domain = facts({ method: 'GET', path: '/ext/bridge', transport: 'upgrade', headers: { origin: ORIGIN, host: 'iamdead.men' } })
    const forwarded = facts({
      method: 'GET', path: '/ext/bridge', transport: 'upgrade',
      headers: { origin: ORIGIN, host: '127.0.0.1:3080', 'x-forwarded-for': '1.2.3.4' },
    })
    expect(rule(domain)).toBe('required')
    expect(handlers[0]?.(domain, 'required')).toBeUndefined()
    expect(rule(forwarded)).toBe('required')
    expect(handlers[0]?.(forwarded, 'required')).toBeUndefined()
  })

  it('auth rule returns anonymous only for extension requests', () => {
    const rule = extAuthRule(() => policyWith())
    expect(rule(facts({ method: 'POST' }))).toBe('anonymous')
    expect(rule(facts({ method: 'POST', headers: { origin: 'https://evil.test', host: '127.0.0.1:3080' } }))).toBe('required')
    expect(rule(facts({ method: 'POST', path: '/api/x' }))).toBe('required')
  })

  it('authorize listener prepends and allows only matching requests', () => {
    const calls: Array<{ name: string; fn: (request: ExtRequestFacts, policyName: string) => unknown; opts: { prepend?: boolean } }> = []
    const dispose = vi.fn()
    const ctx = {
      on: (name: string, fn: (request: ExtRequestFacts, policyName: string) => unknown, opts: { prepend?: boolean }) => {
        calls.push({ name, fn, opts })
        return dispose
      },
    }
    const off = registerExtAuthorize(ctx as never, () => policyWith())
    expect(calls[0]?.name).toBe('webserver/authorize')
    expect(calls[0]?.opts.prepend).toBe(true)
    expect(calls[0]?.fn(facts({ method: 'POST' }), 'anonymous')).toEqual({ kind: 'allow' })
    const bad = facts({ method: 'POST', headers: { origin: 'https://evil.test', host: '127.0.0.1:3080' } })
    expect(calls[0]?.fn(bad, 'required')).toBeUndefined()
    off()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('cors headers never wildcard or credentials', () => {
    for (const headers of [corsHeaders(ORIGIN), preflightHeaders(ORIGIN)]) {
      expect(Object.values(headers)).not.toContain('*')
      expect(Object.keys(headers).map((key) => key.toLowerCase())).not.toContain('access-control-allow-credentials')
      expect(headers['access-control-allow-origin']).toBe(ORIGIN)
      expect(headers.vary).toBe('Origin')
    }
    expect(preflightHeaders(ORIGIN)['access-control-allow-headers']).toBe(`content-type, ${TOKEN_HEADER}`)
    expect(preflightHeaders(ORIGIN)['access-control-allow-methods']).toBe('POST, OPTIONS')
  })

  it('preflight 204 for allowed origin, 401 otherwise', () => {
    const ok = fakeRes()
    answerPreflight(fakeReq({ origin: ORIGIN, host: '127.0.0.1:3080' }, '127.0.0.1', 'OPTIONS'), ok.res, policyWith())
    expect(ok.status()).toBe(204)
    expect(ok.headers()['access-control-allow-origin']).toBe(ORIGIN)
    const bad = fakeRes()
    answerPreflight(fakeReq({ origin: 'https://evil.test' }, '127.0.0.1', 'OPTIONS'), bad.res, policyWith())
    expect(bad.status()).toBe(401)
    expect(Object.keys(bad.headers()).some((key) => key.startsWith('access-control'))).toBe(false)
  })

  it('token required unless loopback remote and loopback host', () => {
    const policy = policyWith({ DSH_BROWSER_TRUSTED_HOSTS: 'iamdead.men' })
    const base = { origin: ORIGIN, host: '127.0.0.1:3080' }
    expect(checkResolveAccess(fakeReq(base), policy, TOKEN)).toEqual({ ok: true, origin: ORIGIN })
    expect(checkResolveAccess(fakeReq({ origin: ORIGIN, host: 'iamdead.men' }), policy, TOKEN)).toEqual({ ok: false, reason: 'bad-token' })
    expect(checkResolveAccess(fakeReq({ ...base, 'x-forwarded-for': '1.2.3.4' }), policy, TOKEN)).toEqual({ ok: false, reason: 'bad-token' })
    expect(checkResolveAccess(fakeReq({ ...base, via: '1.1 nginx' }), policy, TOKEN)).toEqual({ ok: false, reason: 'bad-token' })
    expect(checkResolveAccess(fakeReq({ ...base, [TOKEN_HEADER]: TOKEN }, '10.0.0.2'), policy, TOKEN)).toEqual({ ok: true, origin: ORIGIN })
    expect(checkResolveAccess(fakeReq({ ...base, [TOKEN_HEADER]: 'wrong' }, '10.0.0.2'), policy, TOKEN)).toEqual({ ok: false, reason: 'bad-token' })
    expect(checkResolveAccess(fakeReq({ origin: ORIGIN, host: 'iamdead.men', [TOKEN_HEADER]: TOKEN }), policy, TOKEN)).toEqual({ ok: true, origin: ORIGIN })
    expect(checkResolveAccess(fakeReq({ origin: 'https://evil.test', host: '127.0.0.1:3080' }), policy, TOKEN)).toEqual({ ok: false, reason: 'bad-origin' })
    expect(checkResolveAccess(fakeReq({ origin: ORIGIN, host: 'evil.test', [TOKEN_HEADER]: TOKEN }), policy, TOKEN)).toEqual({ ok: false, reason: 'bad-host' })
  })

  it('duplicate or array origin and host headers are rejected', () => {
    const policy = policyWith()
    const dupOrigin = facts({ method: 'POST', headers: { origin: [ORIGIN, ORIGIN], host: '127.0.0.1:3080' } })
    const dupHost = facts({ method: 'POST', headers: { origin: ORIGIN, host: ['127.0.0.1:3080', 'evil.test'] } })
    expect(isExtensionRequest(dupOrigin, policy)).toBe(false)
    expect(isExtensionRequest(dupHost, policy)).toBe(false)
    expect(isDirectLoopback({ host: ['127.0.0.1:3080', '127.0.0.1:3080'] })).toBe(false)
    expect(checkResolveAccess({ ...fakeReq({ host: '127.0.0.1:3080' }), headers: { origin: [ORIGIN, ORIGIN], host: '127.0.0.1:3080' } } as IncomingMessage, policy, TOKEN))
      .toEqual({ ok: false, reason: 'bad-origin' })
  })

  it('realpath failure falls back to the given directory', () => {
    const throwing: ExtCorsDeps = { env: {}, extensionDir: () => '/ext', realpath: () => { throw new Error('ENOENT') } }
    const policy = extOriginPolicy(throwing, undefined)
    expect(policy.allowedOrigins.has(`chrome-extension://${extensionIdFromPath('/ext')}`)).toBe(true)
  })

  it('loopback remote forms and bind host match', () => {
    const policy = policyWith({}, 'Example.Lan')
    for (const remote of ['::1', '::ffff:127.0.0.1']) {
      expect(checkResolveAccess(fakeReq({ origin: ORIGIN, host: '[::1]:3080' }, remote), policy, TOKEN)).toEqual({ ok: true, origin: ORIGIN })
    }
    expect(checkResolveAccess(fakeReq({ origin: ORIGIN, host: '127.0.0.1:3080' }, '::ffff:10.0.0.2'), policy, TOKEN)).toEqual({ ok: false, reason: 'bad-token' })
    expect(isAllowedHost('example.lan:3080', policy)).toBe(true)
    expect(isAllowedHost('other.lan:3080', policy)).toBe(false)
    expect(isAllowedHost('[::1', policy)).toBe(false)
  })

  it('default deps read the process environment', () => {
    expect(defaultExtCorsDeps().env).toBe(process.env)
    expect(typeof defaultExtCorsDeps().extensionDir()).toBe('string')
  })
})

describe('ext-cors real http', () => {
  let server: Server | undefined

  afterEach(async () => {
    const closing = server
    server = undefined
    if (closing !== undefined) await new Promise<void>((done) => { closing.close(() => { done() }) })
  })

  interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: string }

  async function start(): Promise<number> {
    const policy = policyWith()
    const handlerDeps: ResolveHandlerDeps = {
      access: (req) => checkResolveAccess(req, policy, TOKEN),
      preflight: (req, res) => { answerPreflight(req, res, policy) },
      corsHeaders,
      resolve: () => Promise.resolve({
        ok: true,
        response: {
          protocolVersion: 1,
          profile: { id: '0123456789abcdef', name: 'work', userDataDir: '/u', description: 'd' },
          bridge: { port: 61000, url: 'ws://127.0.0.1:61000/ext/bridge' },
          active: false,
          launchedByDsh: false,
        },
      }),
    }
    const handler = createResolveHandler(handlerDeps)
    server = createServer((req, res) => { void handler(req, res) })
    await new Promise<void>((done) => { server?.listen(0, '127.0.0.1', done) })
    return (server.address() as AddressInfo).port
  }

  function send(port: number, method: string, headers: Record<string, string>, body = ''): Promise<Reply> {
    return new Promise((resolvePromise, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, method, path: '/ext/profile/resolve', headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => { resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }) })
      })
      req.on('error', reject)
      req.end(body)
    })
  }

  const valid = JSON.stringify({ protocolVersion: 1, installId: INSTALL_ID, profileHint: 'work', extensionId: EXT_ID, extensionVersion: '1.0.0' })

  it('real http: resolve route end to end', async () => {
    const port = await start()
    const pre = await send(port, 'OPTIONS', { origin: ORIGIN, 'access-control-request-headers': `content-type, ${TOKEN_HEADER}` })
    expect(pre.status).toBe(204)
    expect(pre.headers['access-control-allow-headers']).toBe(`content-type, ${TOKEN_HEADER}`)
    const evil = await send(port, 'POST', { origin: 'https://evil.test' }, valid)
    expect(evil.status).toBe(401)
    expect(evil.headers['access-control-allow-origin']).toBeUndefined()
    expect((await send(port, 'GET', { origin: ORIGIN })).status).toBe(405)
    expect((await send(port, 'POST', { origin: ORIGIN }, 'x'.repeat(4097))).status).toBe(400)
    expect((await send(port, 'POST', { origin: ORIGIN, host: 'evil.test' }, valid)).status).toBe(401)
    expect((await send(port, 'POST', { origin: ORIGIN, 'x-forwarded-for': '1.2.3.4' }, valid)).status).toBe(401)
    const good = await send(port, 'POST', { origin: ORIGIN }, valid)
    expect(good.status).toBe(200)
    expect(good.headers['access-control-allow-origin']).toBe(ORIGIN)
    expect(good.headers['access-control-allow-credentials']).toBeUndefined()
  })
})
