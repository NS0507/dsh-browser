// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  INSTALL_ID_KEY,
  RESOLVE_RETRIES,
  RESOLVE_RETRY_DELAY_MS,
  RESOLVE_TIMEOUT_MS,
  getOrCreateInstallId,
  profileHintFromUrl,
  resolveEndpoint,
  resolveProfileBridge,
  type ResolveClientDeps,
} from '../src/background/profile-resolve.ts'

const EXT_ID = 'a'.repeat(32)
const OTHER_ID = 'b'.repeat(32)
const INSTALL_ID = '12345678-1234-4234-8234-123456789abc'
const MAIN_BRIDGE = 'ws://127.0.0.1:3080/ext/bridge'
const TIMEOUT_MS = 1_000

interface FetchCall { url: string; init: RequestInit }

function makeDeps(fetchImpl: (url: string, init: RequestInit) => Promise<Response>, stored: Record<string, unknown> = {}) {
  const calls: FetchCall[] = []
  const store: Record<string, unknown> = { ...stored }
  const randomUUID = vi.fn(() => INSTALL_ID)
  const sleep = vi.fn(async (_ms: number) => undefined)
  const deps: ResolveClientDeps = {
    fetch: ((url: string, init: RequestInit) => {
      calls.push({ url, init })
      return fetchImpl(url, init)
    }) as unknown as typeof fetch,
    storage: {
      get: vi.fn(async (key: string) => (key in store ? { [key]: store[key] } : {})),
      set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(store, items) }),
    } as unknown as ResolveClientDeps['storage'],
    randomUUID,
    extensionId: EXT_ID,
    extensionVersion: '1.2.3',
    timeoutMs: TIMEOUT_MS,
    sleep,
  }
  return { deps, calls, store, randomUUID, sleep }
}

function okResponse(url = 'ws://127.0.0.1:61000/ext/bridge'): Response {
  return new Response(JSON.stringify({
    protocolVersion: 1,
    profile: { id: '0123456789abcdef', name: 'work', userDataDir: '/x', description: 'd' },
    bridge: { port: 61000, url },
    active: false,
    launchedByDsh: true,
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

function statusResponse(status: number): Response {
  return new Response('{}', { status })
}

const input = { mainBridgeUrl: MAIN_BRIDGE, token: 't', profileHint: 'work' }

afterEach(() => {
  vi.useRealTimers()
})

describe('profile resolve client', () => {
  it('extracts hint only from own panel url', () => {
    expect(profileHintFromUrl(`chrome-extension://${EXT_ID}/panel/index.html?profile=work`, EXT_ID)).toBe('work')
    expect(profileHintFromUrl(`chrome-extension://${OTHER_ID}/panel/index.html?profile=work`, EXT_ID)).toBeUndefined()
    expect(profileHintFromUrl(`chrome-extension://${EXT_ID}/panel/index.html?profile=../x`, EXT_ID)).toBeUndefined()
    expect(profileHintFromUrl('https://evil.test/panel/index.html?profile=work', EXT_ID)).toBeUndefined()
    expect(profileHintFromUrl(undefined, EXT_ID)).toBeUndefined()
    expect(profileHintFromUrl('not a url', EXT_ID)).toBeUndefined()
    expect(profileHintFromUrl(`chrome-extension://${EXT_ID}/panel/index.html`, EXT_ID)).toBeUndefined()
    expect(profileHintFromUrl(`chrome-extension://${EXT_ID}/other.html?profile=work`, EXT_ID)).toBeUndefined()
  })

  it('builds resolve endpoint from ws and wss', () => {
    expect(resolveEndpoint('ws://127.0.0.1:3080/ext/bridge')).toBe('http://127.0.0.1:3080/ext/profile/resolve')
    expect(resolveEndpoint('wss://iamdead.men/ext/bridge')).toBe('https://iamdead.men/ext/profile/resolve')
    expect(resolveEndpoint('http://x')).toBeUndefined()
    expect(resolveEndpoint('garbage')).toBeUndefined()
  })

  it('creates install id once', async () => {
    const { deps, randomUUID, store } = makeDeps(async () => okResponse())
    expect(await getOrCreateInstallId(deps)).toBe(INSTALL_ID)
    expect(randomUUID).toHaveBeenCalledTimes(1)
    expect(store[INSTALL_ID_KEY]).toBe(INSTALL_ID)
    expect(await getOrCreateInstallId(deps)).toBe(INSTALL_ID)
    expect(randomUUID).toHaveBeenCalledTimes(1)
  })

  it('posts json with token header', async () => {
    const { deps, calls } = makeDeps(async () => okResponse())
    const result = await resolveProfileBridge(input, deps)
    expect(result).toEqual({ ok: true, bridgeUrl: 'ws://127.0.0.1:61000/ext/bridge', profile: 'work' })
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.url).toBe('http://127.0.0.1:3080/ext/profile/resolve')
    expect(call.init.method).toBe('POST')
    const headers = call.init.headers as Record<string, string>
    expect(headers['content-type']).toBe('application/json')
    expect(headers['x-dsh-bridge-token']).toBe('t')
    expect(JSON.parse(call.init.body as string)).toEqual({
      protocolVersion: 1,
      installId: INSTALL_ID,
      profileHint: 'work',
      extensionId: EXT_ID,
      extensionVersion: '1.2.3',
    })
  })

  it('posts without token header when token is empty', async () => {
    const { deps, calls } = makeDeps(async () => okResponse())
    await resolveProfileBridge({ ...input, token: '' }, deps)
    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers['content-type']).toBe('application/json')
    expect('x-dsh-bridge-token' in headers).toBe(false)
  })

  it('accepts loopback bridge url', async () => {
    const { deps } = makeDeps(async () => okResponse('ws://127.0.0.1:61000/ext/bridge'))
    const result = await resolveProfileBridge(input, deps)
    expect(result.ok).toBe(true)
  })

  it('rejects non-loopback or wrong path bridge url', async () => {
    for (const bad of ['ws://evil.test:61000/ext/bridge', 'ws://127.0.0.1:61000/x', 'wss://127.0.0.1:61000/ext/bridge']) {
      const { deps, calls } = makeDeps(async () => okResponse(bad))
      const result = await resolveProfileBridge(input, deps)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.warning.length).toBeGreaterThan(0)
      expect(calls).toHaveLength(1)
    }
  })

  it('rejects unparsable or unusable responses', async () => {
    const garbage = makeDeps(async () => new Response('nope', { status: 200 }))
    expect((await resolveProfileBridge(input, garbage.deps)).ok).toBe(false)
    const noBridge = makeDeps(async () => new Response('{"bridge":{}}', { status: 200 }))
    expect((await resolveProfileBridge(input, noBridge.deps)).ok).toBe(false)
    const badEndpoint = makeDeps(async () => okResponse())
    const result = await resolveProfileBridge({ ...input, mainBridgeUrl: 'http://x' }, badEndpoint.deps)
    expect(result.ok).toBe(false)
    expect(badEndpoint.calls).toHaveLength(0)
  })

  it('maps http errors to warnings', async () => {
    for (const status of [401, 404, 409, 503]) {
      const { deps } = makeDeps(async () => statusResponse(status))
      const result = await resolveProfileBridge(input, deps)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.warning).toContain(String(status))
    }
  })

  it('times out', async () => {
    vi.useFakeTimers()
    const { deps, calls } = makeDeps(() => new Promise<Response>(() => undefined))
    const pending = resolveProfileBridge(input, deps)
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS * (RESOLVE_RETRIES + 1))
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.warning).toMatch(/timed? ?out/i)
    expect(calls).toHaveLength(RESOLVE_RETRIES + 1)
  })

  it('retries transient failures then falls back', async () => {
    const failing = makeDeps(() => Promise.reject('Failed to fetch'))
    const failed = await resolveProfileBridge(input, failing.deps)
    expect(failed.ok).toBe(false)
    expect(failing.calls).toHaveLength(1 + RESOLVE_RETRIES)
    expect(failing.calls).toHaveLength(3)
    expect(failing.sleep).toHaveBeenCalledTimes(2)
    expect(failing.sleep).toHaveBeenNthCalledWith(1, RESOLVE_RETRY_DELAY_MS)
    expect(failing.sleep).toHaveBeenNthCalledWith(2, 500)

    let attempt = 0
    const recovering = makeDeps(async () => (attempt++ === 0 ? statusResponse(503) : okResponse()))
    const recovered = await resolveProfileBridge(input, recovering.deps)
    expect(recovered.ok).toBe(true)
    expect(recovering.calls).toHaveLength(2)
    expect(recovering.sleep).toHaveBeenCalledTimes(1)
  })

  it('does not retry client errors', async () => {
    for (const status of [400, 401, 404, 409]) {
      const { deps, calls, sleep } = makeDeps(async () => statusResponse(status))
      const result = await resolveProfileBridge(input, deps)
      expect(result.ok).toBe(false)
      expect(calls).toHaveLength(1)
      expect(sleep).not.toHaveBeenCalled()
    }
  })

  it('never rejects when storage fails', async () => {
    const { deps, calls } = makeDeps(async () => okResponse())
    deps.storage = { get: vi.fn(() => Promise.reject('storage down')), set: vi.fn() } as unknown as ResolveClientDeps['storage']
    const result = await resolveProfileBridge(input, deps)
    expect(result.ok).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('refuses redirects so the token cannot leave the main bridge', async () => {
    const { deps, calls } = makeDeps(async () => okResponse())
    await resolveProfileBridge(input, deps)
    expect(calls[0]!.init.redirect).toBe('error')
  })

  it('aborts the request when it times out', async () => {
    vi.useFakeTimers()
    const { deps, calls } = makeDeps(() => new Promise<Response>(() => undefined))
    const pending = resolveProfileBridge(input, deps)
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
    expect(calls[0]!.init.signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS * RESOLVE_RETRIES)
    await pending
  })

  it('exposes the documented timeout default', () => {
    expect(RESOLVE_TIMEOUT_MS).toBe(5_000)
  })

  it.todo('user-opened browser: side panel without ?profile= binds by installId')
})
