import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { ProfileError } from '../src/profile-catalog.ts'
import {
  answerProfileRequest,
  answerProfileUpgrade,
  defaultListenerDeps,
  LISTEN_HOST,
  ProfileRouter,
  type ListenerDeps,
  type ListenerHandle,
  type RequestListener,
  type UpgradeListener,
} from '../src/profile-bridge.ts'
import { BridgeToolError, type BridgeServer } from '../src/server.ts'

interface FakeServer {
  hasConnection: ReturnType<typeof vi.fn>
  devToolsSupported: ReturnType<typeof vi.fn>
  requestTool: ReturnType<typeof vi.fn>
  handleUpgrade: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

function fakeServer(connected = true, devtools = false): FakeServer {
  return {
    hasConnection: vi.fn(() => connected),
    devToolsSupported: vi.fn(() => devtools),
    requestTool: vi.fn(async () => 'ok'),
    handleUpgrade: vi.fn(),
    close: vi.fn(async () => undefined),
  }
}

const asServer = (s: FakeServer): BridgeServer => s as unknown as BridgeServer

function fakeListener(): { deps: ListenerDeps; listen: ReturnType<typeof vi.fn>; closes: ReturnType<typeof vi.fn>[] } {
  const closes: ReturnType<typeof vi.fn>[] = []
  const listen = vi.fn(async (port: number, _host: string, _r: RequestListener, _u: UpgradeListener): Promise<ListenerHandle> => {
    const close = vi.fn(async () => undefined)
    closes.push(close)
    return { port, close }
  })
  return { deps: { listen } as unknown as ListenerDeps, listen, closes }
}

function makeRouter(opts: { main?: FakeServer; servers?: Record<string, FakeServer>; listener?: ListenerDeps } = {}) {
  const main = opts.main ?? fakeServer()
  const servers = opts.servers ?? {}
  const onActiveChange = vi.fn()
  const fl = fakeListener()
  const router = new ProfileRouter(asServer(main), {
    listener: opts.listener ?? fl.deps,
    makeServer: (name) => asServer(servers[name] ?? fakeServer()),
    onActiveChange,
  })
  return { router, main, servers, onActiveChange, fl }
}

function fakeReq(host: string | undefined, url = '/', method = 'GET'): IncomingMessage {
  return { headers: host === undefined ? {} : { host }, url, method } as unknown as IncomingMessage
}

function fakeRes(): { res: ServerResponse; writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> } {
  const writeHead = vi.fn()
  const end = vi.fn()
  return { res: { writeHead, end } as unknown as ServerResponse, writeHead, end }
}

function fakeSocket(): { socket: Duplex; end: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> } {
  const end = vi.fn()
  const destroy = vi.fn()
  return { socket: { end, destroy } as unknown as Duplex, end, destroy }
}

describe('profile-bridge', () => {
  it('binds 127.0.0.1 only', async () => {
    const { router, fl } = makeRouter()
    await router.open('a', 61000)
    expect(LISTEN_HOST).toBe('127.0.0.1')
    expect(fl.listen).toHaveBeenCalledTimes(1)
    expect(fl.listen.mock.calls[0]?.[0]).toBe(61000)
    expect(fl.listen.mock.calls[0]?.[1]).toBe('127.0.0.1')
  })

  it('parallel open same port binds once', async () => {
    const { router, fl } = makeRouter()
    const [x, y] = await Promise.all([router.open('a', 61000), router.open('a', 61000)])
    expect(fl.listen).toHaveBeenCalledTimes(1)
    expect(x).toBe(y)
    expect(router.list()).toHaveLength(1)
    expect(router.get('a')?.port).toBe(61000)
  })

  it('open maps bind failure to port-unavailable', async () => {
    const listen = vi.fn(async () => { throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' }) })
    const { router } = makeRouter({ listener: { listen } as unknown as ListenerDeps })
    const err = await router.open('a', 61000).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProfileError)
    expect((err as ProfileError).code).toBe('port-unavailable')
    expect(router.get('a')).toBeUndefined()
    // a failed open does not poison the next attempt
    listen.mockResolvedValueOnce({ port: 61000, close: async () => undefined })
    await expect(router.open('a', 61000)).resolves.toBeDefined()
  })

  it('bridge-closed error names profile', async () => {
    const a = fakeServer(false)
    const { router } = makeRouter({ servers: { a } })
    await router.open('a', 61000)
    router.setActive('a')
    const ctl = new AbortController()
    let thrown: unknown
    try { void router.requestTool('x', {}, ctl.signal) } catch (e) { thrown = e }
    expect(thrown).toBeInstanceOf(BridgeToolError)
    expect((thrown as BridgeToolError).code).toBe('bridge-closed')
    expect((thrown as BridgeToolError).message).toContain('"a"')
    expect(a.requestTool).not.toHaveBeenCalled()
    expect(router.hasConnection()).toBe(false)
  })

  it('routes tool calls to active profile', async () => {
    const a = fakeServer()
    const b = fakeServer()
    const { router, main } = makeRouter({ servers: { a, b } })
    await router.open('a', 61000)
    await router.open('b', 61001)
    router.setActive('b')
    const ctl = new AbortController()
    await router.requestTool('browser_tabs', { q: 1 }, ctl.signal, 5, 'sess')
    expect(b.requestTool).toHaveBeenCalledWith('browser_tabs', { q: 1 }, ctl.signal, 5, 'sess')
    expect(a.requestTool).not.toHaveBeenCalled()
    expect(main.requestTool).not.toHaveBeenCalled()
    expect(router.anyConnection()).toBe(true)
  })

  it('falls back to main when no active profile', async () => {
    const { router, main } = makeRouter()
    const ctl = new AbortController()
    await router.requestTool('browser_tabs', {}, ctl.signal)
    expect(main.requestTool).toHaveBeenCalledTimes(1)
    expect(router.activeName()).toBeUndefined()
    expect(router.hasConnection()).toBe(true)
  })

  it('keeps other profiles connected after switch', async () => {
    const a = fakeServer()
    const b = fakeServer()
    const { router } = makeRouter({ servers: { a, b } })
    await router.open('a', 61000)
    await router.open('b', 61001)
    router.setActive('a')
    router.setActive('b')
    expect(a.close).not.toHaveBeenCalled()
    expect(router.list().map((p) => p.name).sort()).toEqual(['a', 'b'])
  })

  it('setActive calls onActiveChange only on change', async () => {
    const { router, onActiveChange } = makeRouter()
    router.setActive('a')
    router.setActive('a')
    expect(onActiveChange).toHaveBeenCalledTimes(1)
    expect(router.activeName()).toBe('a')
    router.setActive(undefined)
    expect(onActiveChange).toHaveBeenCalledTimes(2)
  })

  it('syncs devtools from active server only', async () => {
    const a = fakeServer(true, false)
    const b = fakeServer(true, true)
    const { router } = makeRouter({ servers: { a, b } })
    await router.open('a', 61000)
    await router.open('b', 61001)
    router.setActive('b')
    expect(router.devToolsSupported()).toBe(true)
    router.setActive('a')
    expect(router.devToolsSupported()).toBe(false)
  })

  it('rejects foreign Host header', () => {
    const server = fakeServer()
    const { socket, end, destroy } = fakeSocket()
    answerProfileUpgrade(fakeReq('evil.test:61000', '/ext/bridge'), socket, Buffer.alloc(0), 61000, asServer(server))
    expect(server.handleUpgrade).not.toHaveBeenCalled()
    expect(end.mock.calls.length + destroy.mock.calls.length).toBeGreaterThan(0)
    expect(String(end.mock.calls[0]?.[0] ?? '')).toContain('403')
    // a rebinding host on the right port, and a missing Host, are refused too
    answerProfileUpgrade(fakeReq(undefined, '/ext/bridge'), fakeSocket().socket, Buffer.alloc(0), 61000, asServer(server))
    expect(server.handleUpgrade).not.toHaveBeenCalled()
    // the right host and path is handed to the server
    const ok = fakeSocket()
    answerProfileUpgrade(fakeReq('127.0.0.1:61000', '/ext/bridge'), ok.socket, Buffer.alloc(0), 61000, asServer(server))
    expect(server.handleUpgrade).toHaveBeenCalledTimes(1)
  })

  it('only serves /ext/bridge upgrade', () => {
    const server = fakeServer()
    const { socket, end, destroy } = fakeSocket()
    answerProfileUpgrade(fakeReq('127.0.0.1:61000', '/ext/bridge-config'), socket, Buffer.alloc(0), 61000, asServer(server))
    expect(server.handleUpgrade).not.toHaveBeenCalled()
    expect(end.mock.calls.length + destroy.mock.calls.length).toBeGreaterThan(0)

    const good = fakeRes()
    answerProfileRequest(fakeReq('127.0.0.1:61000', '/anything'), good.res, 61000)
    expect(good.writeHead).toHaveBeenCalledWith(404, expect.anything())
    const bad = fakeRes()
    answerProfileRequest(fakeReq('evil.test:61000', '/anything'), bad.res, 61000)
    expect(bad.writeHead).toHaveBeenCalledWith(403, expect.anything())
    const bridgePath = fakeRes()
    answerProfileRequest(fakeReq('localhost:61000', '/ext/bridge'), bridgePath.res, 61000)
    expect(bridgePath.writeHead).toHaveBeenCalledWith(404, expect.anything())
  })

  it('closeAll closes every listener', async () => {
    const a = fakeServer()
    const b = fakeServer()
    const { router, fl } = makeRouter({ servers: { a, b } })
    await router.open('a', 61000)
    await router.open('b', 61001)
    router.setActive('a')
    await router.closeAll()
    expect(fl.closes).toHaveLength(2)
    for (const close of fl.closes) expect(close).toHaveBeenCalledTimes(1)
    expect(a.close).toHaveBeenCalled()
    expect(b.close).toHaveBeenCalled()
    expect(router.list()).toHaveLength(0)
    expect(router.activeName()).toBeUndefined()
  })

  it('closeProfile of active keeps it active and reports bridge-closed', async () => {
    const a = fakeServer()
    const { router, main } = makeRouter({ servers: { a } })
    await router.open('a', 61000)
    router.setActive('a')
    await router.closeProfile('a')
    expect(router.activeName()).toBe('a')
    expect(router.get('a')).toBeUndefined()
    const ctl = new AbortController()
    let thrown: unknown
    try { void router.requestTool('x', {}, ctl.signal) } catch (e) { thrown = e }
    expect(thrown).toBeInstanceOf(BridgeToolError)
    expect((thrown as BridgeToolError).code).toBe('bridge-closed')
    expect((thrown as BridgeToolError).message).toContain('"a"')
    expect(main.requestTool).not.toHaveBeenCalled()
    expect(router.hasConnection()).toBe(false)
  })

  it('real loopback listener accepts upgrade path only', async () => {
    const onUpgrade = vi.fn((_req: IncomingMessage, socket: Duplex) => { socket.destroy() })
    const handle = await defaultListenerDeps().listen(0, '127.0.0.1', (req, res) => {
      answerProfileRequest(req, res, handle.port)
    }, onUpgrade)
    try {
      expect(handle.port).toBeGreaterThan(0)
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: handle.port, path: '/', method: 'GET' }, (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        req.on('error', reject)
        req.end()
      })
      expect(status).toBe(404)
      const taken = await defaultListenerDeps().listen(handle.port, '127.0.0.1', () => undefined, () => undefined).catch((e: unknown) => e)
      expect((taken as NodeJS.ErrnoException).code).toBe('EADDRINUSE')
    } finally {
      await handle.close()
    }
  })

  it('parallel open of one profile on two ports leaves a single listener', async () => {
    const { router, fl } = makeRouter()
    await Promise.all([router.open('a', 61000), router.open('a', 61001)])
    expect(router.list()).toHaveLength(1)
    const kept = router.get('a')?.port
    const closedIdx = fl.closes.findIndex((c) => c.mock.calls.length > 0)
    expect(fl.closes).toHaveLength(2)
    expect(closedIdx).toBe(kept === 61000 ? 1 : 0)
  })

  it('refuses a real upgrade with a delivered 403 status line', async () => {
    const server = fakeServer()
    const handle = await defaultListenerDeps().listen(0, '127.0.0.1', () => undefined, (req, socket, head) => {
      answerProfileUpgrade(req, socket, head, handle.port, asServer(server))
    })
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({
          host: '127.0.0.1', port: handle.port, path: '/ext/bridge', headers: { connection: 'Upgrade', upgrade: 'websocket', host: 'evil.test' },
        })
        req.on('response', (res) => { res.resume(); resolve(res.statusCode ?? 0) })
        req.on('upgrade', () => { reject(new Error('unexpected upgrade')) })
        req.on('error', reject)
        req.end()
      })
      expect(status).toBe(403)
      expect(server.handleUpgrade).not.toHaveBeenCalled()
    } finally {
      await handle.close()
    }
  })
})
