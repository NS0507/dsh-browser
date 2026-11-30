import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { defaultListenerDeps, ProfileRouter } from '../src/profile-bridge.ts'
import type { BridgeServer } from '../src/server.ts'
import { DEFAULT_PORT_RANGE, ProfileStore } from '../src/profile-store.ts'
import { ProfileError } from '../src/profile-catalog.ts'
import type { BrowserProfile } from '../src/profile-catalog.ts'
import {
  createResolveHandler,
  MAX_BINDINGS,
  MAX_RESOLVE_BODY_BYTES,
  parseResolveRequest,
  readJsonBody,
  RESOLVE_STATUS,
  resolveProfileFor,
} from '../src/profile-resolve.ts'
import type { ResolveHandlerDeps, ResolveOutcome, ResolveRequest, ResolveServiceDeps } from '../src/profile-resolve.ts'

const ORIGIN = `chrome-extension://${'a'.repeat(32)}`
const OTHER_ID = 'b'.repeat(32)
const INSTALL_ID = '123e4567-e89b-42d3-a456-426614174000'
const BRIDGE_PORT = 61000
const PROFILE_ID = '0123456789abcdef'

const VALID: ResolveRequest = {
  protocolVersion: 1,
  installId: INSTALL_ID,
  profileHint: 'work',
  extensionId: 'a'.repeat(32),
  extensionVersion: '1.2.3',
}

function fakeReq(method: string, body: string | Buffer = '', headers: Record<string, string> = {}): IncomingMessage {
  const req = Readable.from(body.length === 0 ? [] : [Buffer.from(body)]) as unknown as IncomingMessage
  Object.assign(req, { method, headers, url: '/ext/profile/resolve' })
  return req
}

interface FakeRes {
  res: ServerResponse
  status(): number | undefined
  headers(): Record<string, string>
  body(): string
}

function fakeRes(): FakeRes {
  let status: number | undefined
  let headers: Record<string, string> = {}
  let body = ''
  const res = {
    writeHead: (code: number, given: Record<string, string> = {}) => {
      status = code
      headers = Object.fromEntries(Object.entries(given).map(([key, value]) => [key.toLowerCase(), value]))
      return res
    },
    end: (chunk?: string) => {
      body = chunk ?? ''
    },
  }
  return { res: res as unknown as ServerResponse, status: () => status, headers: () => headers, body: () => body }
}

function okResponse(): ResolveOutcome {
  return {
    ok: true,
    response: {
      protocolVersion: 1,
      profile: { id: PROFILE_ID, name: 'work', userDataDir: '/data/work', description: 'Work' },
      bridge: { port: BRIDGE_PORT, url: `ws://127.0.0.1:${BRIDGE_PORT}/ext/bridge` },
      active: false,
      launchedByDsh: false,
    },
  }
}

function makeHandlerDeps(overrides: Partial<ResolveHandlerDeps> = {}): ResolveHandlerDeps {
  return {
    access: vi.fn(() => ({ ok: true as const, origin: ORIGIN })),
    preflight: vi.fn(),
    corsHeaders: (origin: string) => ({ 'access-control-allow-origin': origin, vary: 'Origin' }),
    resolve: vi.fn(async () => okResponse()),
    ...overrides,
  }
}

async function run(deps: ResolveHandlerDeps, req: IncomingMessage): Promise<FakeRes> {
  const out = fakeRes()
  await createResolveHandler(deps)(req, out.res)
  return out
}

function expectError(out: FakeRes, status: number, code: string): void {
  expect(out.status()).toBe(status)
  expect(JSON.parse(out.body())).toEqual({ protocolVersion: 1, error: { code, message: expect.any(String) } })
  expect(out.headers()['content-type']).toBe('application/json')
  expect(out.headers()['cache-control']).toBe('no-store')
}

const WORK: BrowserProfile = { name: 'work', description: 'Work', userDataDir: '/data/work', useFor: ['crm'] }

interface ServiceKit {
  deps: ResolveServiceDeps
  open: ReturnType<typeof vi.fn>
  assignPort: ReturnType<typeof vi.fn>
}

function makeService(overrides: Partial<ResolveServiceDeps> = {}, profiles: BrowserProfile[] = [WORK]): ServiceKit {
  const open = vi.fn(async (name: string, port: number) => ({ name, port, server: {} }))
  const assignPort = vi.fn(async () => BRIDGE_PORT)
  const store = { get: (name: string) => profiles.find((profile) => profile.name === name), assignPort }
  const deps = {
    store: () => store,
    router: { open, get: () => undefined, activeName: () => undefined },
    lockOf: () => ({ kind: 'none' as const }),
    isOwnedByDsh: () => false,
    profileId: () => PROFILE_ID,
    bindings: new Map<string, string>(),
    ...overrides,
  } as unknown as ResolveServiceDeps
  return { deps, open, assignPort }
}

describe('profile-resolve handler', () => {
  it('options delegates to preflight', async () => {
    const deps = makeHandlerDeps()
    await run(deps, fakeReq('OPTIONS'))
    expect(deps.preflight).toHaveBeenCalledTimes(1)
    expect(deps.resolve).not.toHaveBeenCalled()
  })

  it('rejects other methods with 405', async () => {
    const out = await run(makeHandlerDeps(), fakeReq('GET'))
    expectError(out, RESOLVE_STATUS['method-not-allowed'], 'method-not-allowed')
    expect(out.headers().allow).toBe('POST, OPTIONS')
  })

  it('rejects bad access with 401 and no cors header', async () => {
    const deps = makeHandlerDeps({ access: () => ({ ok: false, reason: 'bad-token' }) })
    const out = await run(deps, fakeReq('POST', JSON.stringify(VALID)))
    expectError(out, 401, 'unauthorized')
    expect(out.body()).not.toContain('bad-token')
    expect(out.headers()['access-control-allow-origin']).toBeUndefined()
    expect(deps.resolve).not.toHaveBeenCalled()
  })

  it('rejects oversized body with 400', async () => {
    const out = await run(makeHandlerDeps(), fakeReq('POST', 'x'.repeat(MAX_RESOLVE_BODY_BYTES + 1)))
    expectError(out, 400, 'bad-request')
    expect(out.headers()['access-control-allow-origin']).toBe(ORIGIN)
  })

  it('rejects invalid json and schema with 400', async () => {
    const { installId: _omitted, ...withoutInstall } = VALID
    const bodies = [
      '{',
      JSON.stringify(withoutInstall),
      JSON.stringify({ ...VALID, protocolVersion: 2 }),
      JSON.stringify({ ...VALID, profileHint: '../x' }),
    ]
    for (const body of bodies) {
      const deps = makeHandlerDeps()
      const out = await run(deps, fakeReq('POST', body))
      expectError(out, 400, 'bad-request')
      expect(deps.resolve).not.toHaveBeenCalled()
    }
  })

  it('rejects extensionId not matching origin with 401', async () => {
    const deps = makeHandlerDeps()
    const out = await run(deps, fakeReq('POST', JSON.stringify({ ...VALID, extensionId: OTHER_ID })))
    expectError(out, 401, 'unauthorized')
    expect(out.headers()['access-control-allow-origin']).toBeUndefined()
    expect(deps.resolve).not.toHaveBeenCalled()
  })

  it('maps unknown-profile to 404', async () => {
    const resolve = vi.fn(async (): Promise<ResolveOutcome> => ({ ok: false, code: 'unknown-profile', message: 'no such profile' }))
    const out = await run(makeHandlerDeps({ resolve }), fakeReq('POST', JSON.stringify(VALID)))
    expectError(out, 404, 'unknown-profile')
  })

  it('maps locked-external to 409', async () => {
    const resolve = vi.fn(async (): Promise<ResolveOutcome> => ({ ok: false, code: 'locked-external', message: 'held' }))
    const out = await run(makeHandlerDeps({ resolve }), fakeReq('POST', JSON.stringify(VALID)))
    expectError(out, 409, 'locked-external')
  })

  it('maps port-unavailable to 503', async () => {
    const resolve = vi.fn(async (): Promise<ResolveOutcome> => ({ ok: false, code: 'port-unavailable', message: 'no port' }))
    const out = await run(makeHandlerDeps({ resolve }), fakeReq('POST', JSON.stringify(VALID)))
    expectError(out, 503, 'port-unavailable')
  })

  it('returns 200 with loopback bridge url and cors header', async () => {
    const deps = makeHandlerDeps()
    const out = await run(deps, fakeReq('POST', JSON.stringify(VALID)))
    expect(out.status()).toBe(200)
    const body = JSON.parse(out.body())
    expect(body).toEqual((okResponse() as Extract<ResolveOutcome, { ok: true }>).response)
    expect(body.bridge.url).toBe('ws://127.0.0.1:61000/ext/bridge')
    expect(out.headers()['access-control-allow-origin']).toBe(ORIGIN)
    expect(out.headers().vary).toContain('Origin')
    expect(out.headers()['cache-control']).toBe('no-store')
    expect(deps.resolve).toHaveBeenCalledWith(VALID)
  })

  it('answers 503 instead of crashing when resolve throws', async () => {
    const resolve = vi.fn(async (): Promise<ResolveOutcome> => {
      throw new ProfileError('catalog-invalid', 'broken catalog')
    })
    const out = await run(makeHandlerDeps({ resolve }), fakeReq('POST', JSON.stringify(VALID)))
    expectError(out, 503, 'port-unavailable')
  })
})

describe('profile-resolve request parsing', () => {
  it('readJsonBody settles when the client aborts before the body ends', async () => {
    const req = new Readable({ read() {} }) as unknown as IncomingMessage
    const pending = readJsonBody(req, MAX_RESOLVE_BODY_BYTES)
    ;(req as unknown as Readable).destroy()
    expect(await pending).toEqual({ ok: false, reason: 'invalid-json' })
  })

  it('parseResolveRequest accepts the exact schema and rejects extras', () => {
    expect(parseResolveRequest(VALID)).toEqual(VALID)
    expect(parseResolveRequest({ ...VALID, extra: 1 })).toBeUndefined()
    expect(parseResolveRequest({ ...VALID, installId: 'not-a-uuid' })).toBeUndefined()
    expect(parseResolveRequest({ ...VALID, extensionId: 'z'.repeat(32) })).toBeUndefined()
    expect(parseResolveRequest({ ...VALID, extensionVersion: 'v1' })).toBeUndefined()
    expect(parseResolveRequest({ ...VALID, profileHint: 'Work' })).toBeUndefined()
    expect(parseResolveRequest({ ...VALID, profileHint: 'a'.repeat(65) })).toBeUndefined()
    expect(parseResolveRequest(null)).toBeUndefined()
    expect(parseResolveRequest([VALID])).toBeUndefined()
  })

  it('readJsonBody stops reading once the limit is exceeded', async () => {
    const chunks = [Buffer.alloc(3000), Buffer.alloc(3000), Buffer.alloc(3000)]
    const req = Readable.from(chunks) as unknown as IncomingMessage
    expect(await readJsonBody(req, MAX_RESOLVE_BODY_BYTES)).toEqual({ ok: false, reason: 'too-large' })
    expect((req as unknown as Readable).isPaused()).toBe(true)
    expect((req as unknown as Readable).listenerCount('data')).toBe(0)
    expect(await readJsonBody(fakeReq('POST', '{"a":1}'), MAX_RESOLVE_BODY_BYTES)).toEqual({ ok: true, value: { a: 1 } })
    expect(await readJsonBody(fakeReq('POST', '{'), MAX_RESOLVE_BODY_BYTES)).toEqual({ ok: false, reason: 'invalid-json' })
  })
})

describe('resolveProfileFor', () => {
  it('resolveProfileFor opens listener and binds installId', async () => {
    const kit = makeService()
    const outcome = await resolveProfileFor(VALID, kit.deps)
    expect(kit.open).toHaveBeenCalledWith('work', BRIDGE_PORT)
    expect(kit.deps.bindings.get(INSTALL_ID)).toBe('work')
    expect(outcome).toEqual({
      ok: true,
      response: {
        protocolVersion: 1,
        profile: { id: PROFILE_ID, name: 'work', userDataDir: '/data/work', description: 'Work', useFor: ['crm'] },
        bridge: { port: BRIDGE_PORT, url: 'ws://127.0.0.1:61000/ext/bridge' },
        active: false,
        launchedByDsh: false,
      },
    })
  })

  it('resolveProfileFor maps unknown profile and port failures', async () => {
    const unknown = await resolveProfileFor({ ...VALID, profileHint: 'nope' }, makeService().deps)
    expect(unknown).toMatchObject({ ok: false, code: 'unknown-profile' })
    const unknownKit = makeService()
    await resolveProfileFor({ ...VALID, profileHint: 'nope' }, unknownKit.deps)
    expect(unknownKit.open).not.toHaveBeenCalled()
    expect(unknownKit.deps.bindings.size).toBe(0)
    const kit = makeService()
    kit.open.mockRejectedValueOnce(new ProfileError('port-unavailable', 'in use'))
    expect(await resolveProfileFor(VALID, kit.deps)).toMatchObject({ ok: false, code: 'port-unavailable' })
    expect(kit.deps.bindings.size).toBe(0)
    const noPort = makeService()
    noPort.assignPort.mockRejectedValueOnce(new ProfileError('port-unavailable', 'range full'))
    expect(await resolveProfileFor(VALID, noPort.deps)).toMatchObject({ ok: false, code: 'port-unavailable' })
    expect(noPort.open).not.toHaveBeenCalled()
  })

  it('resolveProfileFor reports locked-external only for foreign lock', async () => {
    const foreign = makeService({ lockOf: () => ({ kind: 'alive', pid: 4242 }), isOwnedByDsh: () => false })
    const refused = await resolveProfileFor(VALID, foreign.deps)
    expect(refused).toMatchObject({ ok: false, code: 'locked-external' })
    expect(foreign.open).not.toHaveBeenCalled()
    expect(foreign.assignPort).not.toHaveBeenCalled()
    expect(foreign.deps.bindings.size).toBe(0)
    const owned = makeService({ lockOf: () => ({ kind: 'alive', pid: 4242 }), isOwnedByDsh: () => true })
    const accepted = await resolveProfileFor(VALID, owned.deps)
    expect(accepted.ok && accepted.response.launchedByDsh).toBe(true)
    const orphan = makeService({ lockOf: () => ({ kind: 'orphan' }) })
    expect((await resolveProfileFor(VALID, orphan.deps)).ok).toBe(true)
  })

  it('bindings are bounded', async () => {
    const kit = makeService()
    const ids = Array.from({ length: MAX_BINDINGS + 1 }, (_, index) => `123e4567-e89b-42d3-a456-${String(index).padStart(12, '0')}`)
    for (const installId of ids) await resolveProfileFor({ ...VALID, installId }, kit.deps)
    expect(kit.deps.bindings.size).toBe(MAX_BINDINGS)
    expect(kit.deps.bindings.has(ids[0] as string)).toBe(false)
    expect(kit.deps.bindings.get(ids[MAX_BINDINGS] as string)).toBe('work')
  })

  it('resolveProfileFor marks active', async () => {
    const kit = makeService({ router: { open: vi.fn(async (name: string, port: number) => ({ name, port, server: {} })), get: () => undefined, activeName: () => 'work' } } as Partial<ResolveServiceDeps>)
    const outcome = await resolveProfileFor(VALID, kit.deps)
    expect(outcome.ok && outcome.response.active).toBe(true)
  })

  it('resolveProfileFor never spawns or changes active', async () => {
    const setActive = vi.fn()
    const kit = makeService({ router: { open: vi.fn(async (name: string, port: number) => ({ name, port, server: {} })), get: () => undefined, activeName: () => undefined, setActive } } as unknown as Partial<ResolveServiceDeps>)
    await resolveProfileFor(VALID, kit.deps)
    expect(setActive).not.toHaveBeenCalled()
  })

  it('resolve twice keeps the same port and listener', async () => {
    const canBind = (port: number): Promise<boolean> => new Promise((done) => {
      const probe = createServer()
      probe.once('error', () => done(false))
      probe.listen(port, '127.0.0.1', () => { probe.close(() => done(true)) })
    })
    const store = new ProfileStore(
      { profiles: [{ ...WORK }], source: { kind: 'inline' } },
      { readFile: () => undefined, writeFile: () => {}, rename: () => {}, canBind, log: () => {}, pid: 1 },
      DEFAULT_PORT_RANGE,
    )
    const closed: string[] = []
    const router = new ProfileRouter({ hasConnection: () => false } as unknown as BridgeServer, {
      listener: defaultListenerDeps(),
      makeServer: (name) => ({ hasConnection: () => false, devToolsSupported: () => false, close: async () => { closed.push(name) } }) as unknown as BridgeServer,
      onActiveChange: () => {},
    })
    const deps: ResolveServiceDeps = {
      store: () => store,
      router,
      lockOf: () => ({ kind: 'none' }),
      isOwnedByDsh: () => false,
      profileId: () => PROFILE_ID,
      bindings: new Map<string, string>(),
    }
    try {
      const first = await resolveProfileFor(VALID, deps)
      const listener = router.get('work')
      const second = await resolveProfileFor(VALID, deps)
      expect(first.ok && second.ok).toBe(true)
      if (!first.ok || !second.ok) return
      expect(second.response.bridge.port).toBe(first.response.bridge.port)
      expect(router.get('work')).toBe(listener)
      expect(closed).toEqual([])
      expect(await canBind(first.response.bridge.port)).toBe(false)
    } finally {
      await router.closeAll()
    }
  })

  it('assignPort still called when profile has no listener', async () => {
    const kit = makeService()
    await resolveProfileFor(VALID, kit.deps)
    expect(kit.assignPort).toHaveBeenCalledTimes(1)
    expect(kit.assignPort).toHaveBeenCalledWith('work')
  })

  it('resolve reuses the port of an open listener without assignPort', async () => {
    const kit = makeService({ router: { open: vi.fn(), get: () => ({ name: 'work', port: 61234, server: {} }), activeName: () => undefined } } as unknown as Partial<ResolveServiceDeps>)
    const outcome = await resolveProfileFor(VALID, kit.deps)
    expect(kit.assignPort).not.toHaveBeenCalled()
    expect(outcome.ok && outcome.response.bridge.port).toBe(61234)
  })
})
