import { ok } from 'node:assert/strict'
import { dirname } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { BridgeServer } from '../src/server.ts'
import { templateDirFor } from '../src/profile-template.ts'
import type { TemplateFs } from '../src/profile-template.ts'
import type { LockDeps } from '../src/profile-lock.ts'
import type { ProfileWiringDeps } from '../src/profile-wiring.ts'
import { mountProfiles } from '../src/profile-wiring.ts'
import { apply as applyPlugin, Config } from '../src/index.ts'

const HOME = '/h'
const EXT = '/ext'
const LEGACY_CATALOG = `${HOME}/browser-profiles.json`
const RESOLVE = '/ext/profile/resolve'
const CATALOG = JSON.stringify({
  profiles: [
    { name: 'default', description: 'd', userDataDir: `${HOME}/browserprofile/default`, default: true },
    { name: 'work', description: 'w', userDataDir: `${HOME}/browserprofile/work` },
    { name: 'plain', description: 'p', userDataDir: `${HOME}/browserprofile/plain` },
  ],
})

const hoisted = vi.hoisted(() => ({
  deps: undefined as ProfileWiringDeps | undefined,
  instances: [] as Array<{ connected: boolean; devtools: boolean }>,
  devtoolsDisposer: vi.fn(),
  registerDevtools: vi.fn(),
  devtoolsFlags: [] as boolean[],
}))

vi.mock('../src/profile-wiring.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/profile-wiring.ts')>()
  return {
    ...original,
    mountProfiles: (...args: Parameters<typeof original.mountProfiles>) =>
      original.mountProfiles(args[0], args[1], args[2], args[3], args[4] ?? hoisted.deps),
  }
})

vi.mock('../src/devtools-tools.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/devtools-tools.ts')>()),
  registerBrowserDevTools: (...args: unknown[]) => {
    hoisted.registerDevtools(...args)
    return new Map([['devtools', hoisted.devtoolsDisposer]])
  },
}))

vi.mock('../src/server.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/server.ts')>()
  class FakeBridgeServer {
    readonly state: { connected: boolean; devtools: boolean }
    constructor() {
      const isMain = hoisted.instances.length === 0
      const flag = hoisted.devtoolsFlags[hoisted.instances.length - 1] ?? true
      this.state = { connected: !isMain, devtools: !isMain && flag }
      hoisted.instances.push(this.state)
    }
    hasConnection(): boolean { return this.state.connected }
    devToolsSupported(): boolean { return this.state.devtools }
    handleUpgrade(): void {}
    async close(): Promise<void> {}
  }
  return { ...original, BridgeServer: FakeBridgeServer }
})

interface Registered { name: string; execute(args: unknown, exec: unknown): Promise<{ text: string }> }

function makeTemplateFs(seed: Record<string, string>): { fs: TemplateFs; touched: string[]; copies: Array<[string, string]> } {
  const files = new Map<string, string>(Object.entries(seed))
  const touched: string[] = []
  const copies: Array<[string, string]> = []
  const dirs = new Set<string>()
  for (const path of files.keys()) for (let dir = dirname(path); dir !== '/'; dir = dirname(dir)) dirs.add(dir)
  const note = (path: string): string => {
    touched.push(path)
    return path
  }
  const fs: TemplateFs = {
    readFile: (path) => files.get(note(path)),
    writeFile: (path, body) => { files.set(note(path), body) },
    mkdirp: (path) => { dirs.add(note(path)) },
    removeTree: (path) => { note(path) },
    exists: (path) => files.has(note(path)) || dirs.has(path),
    listDir: (path) => [...new Set([...files.keys(), ...dirs].filter((key) => dirname(key) === path).map((key) => key.slice(path.length + 1)))],
    isDirectory: (path) => dirs.has(path),
    copyFile: (from, to) => {
      copies.push([from, to])
      files.set(note(to), files.get(note(from)) ?? '')
    },
  }
  return { fs, touched, copies }
}

const TEMPLATE_SEED: Record<string, string> = {
  [`${EXT}/manifest.json`]: '{"version":"1.0.0"}',
  [`${templateDirFor(HOME)}/.template-meta.json`]: JSON.stringify({ extensionVersion: '1.0.0', extensionDir: EXT }),
  [`${templateDirFor(HOME)}/Default/Preferences`]: '{}',
  [`${templateDirFor(HOME)}/First Run`]: '',
  [`${HOME}/browserprofile/default/Default/Cookies`]: 'secret',
}

function makeLockDeps(): LockDeps {
  return {
    readlink: () => undefined,
    hostname: () => 'host',
    pidAlive: () => false,
    procComm: () => undefined,
    procUid: () => undefined,
    procStartTime: () => undefined,
    uid: () => 1,
    kill: () => {},
    sleep: async () => {},
    log: () => {},
  }
}

interface Probe {
  deps: ProfileWiringDeps
  log: string[]
  spawn: ReturnType<typeof vi.fn>
  readCatalog: ReturnType<typeof vi.fn>
  createExclusive: ReturnType<typeof vi.fn>
  storeIo: ReturnType<typeof vi.fn>
  template: ReturnType<typeof makeTemplateFs>
  onSpawn: { run: () => void }
}

function makeDeps(catalogText: string | undefined = CATALOG): Probe {
  const log: string[] = []
  const template = makeTemplateFs(TEMPLATE_SEED)
  const onSpawn = { run: () => {} }
  let alive = true
  const process = { pid: 4242, alive: () => alive, kill: (signal: string) => { log.push(`kill ${signal}`); alive = false } }
  const spawn = vi.fn(() => { onSpawn.run(); return process })
  const readCatalog = vi.fn((path: string) => (path === LEGACY_CATALOG ? catalogText : undefined))
  const createExclusive = vi.fn(() => true)
  const storeIo = vi.fn()
  const deps: ProfileWiringDeps = {
    env: { DSH_BROWSER_EXTENSION_DIR: EXT },
    catalog: { env: {}, dshHome: HOME, readFile: readCatalog, createExclusive, mkdirp: () => {}, warnOnce: () => {} },
    store: {
      readFile: (path) => { storeIo(path); return readCatalog(path) },
      writeFile: (path) => { storeIo(path) },
      rename: () => {},
      canBind: async () => true,
      log: () => {},
      pid: 1,
    },
    listener: { listen: async (port) => ({ port, close: async () => { log.push('listener close') } }) },
    launch: {
      launch: { spawn, findBinary: () => '/bin/chromium', extensionExists: () => true, sleep: async () => {}, settleMs: 0 },
      lock: makeLockDeps(),
      template: template.fs,
      realpath: (path) => path,
      exists: () => true,
      log: () => {},
    },
    cors: { env: {}, extensionDir: () => EXT, realpath: (path) => path },
    status: { readLock: () => ({ kind: 'none' }), listTabsTimeoutMs: 10 },
  }
  return { deps, log, spawn, readCatalog, createExclusive, storeIo, template, onSpawn }
}

function makeMain(): BridgeServer & { connected: boolean } {
  const main = {
    connected: false,
    hasConnection: () => main.connected,
    devToolsSupported: () => false,
    requestTool: vi.fn(),
    handleUpgrade: vi.fn(),
    close: async () => {},
  }
  return main as unknown as BridgeServer & { connected: boolean }
}

function makeProfileServer(): BridgeServer {
  return { hasConnection: () => true, devToolsSupported: () => false, close: async () => {}, handleUpgrade: () => {} } as unknown as BridgeServer
}

function toolsContext() {
  const tools = new Map<string, Registered>()
  const warn = vi.fn()
  const webRegister = vi.fn(() => () => {})
  const on = vi.fn(() => () => {})
  const ctx = {
    tools: { register: (definition: Registered) => { tools.set(definition.name, definition); return () => {} } },
    get: () => undefined,
    on,
    webServer: { register: webRegister },
    logger: { info: () => {}, warn },
  } as unknown as Context
  return { ctx, tools, warn, webRegister, on }
}

function mount(probe: Probe, main = makeMain(), onActiveChange = () => {}) {
  const mounted = mountProfiles(main, makeProfileServer, onActiveChange, undefined, probe.deps)
  ok(mounted !== undefined, 'profiles unexpectedly disabled')
  return { mounted, main }
}

async function run(tools: Map<string, Registered>, name: string, args: unknown): Promise<string> {
  const tool = tools.get(name)
  ok(tool !== undefined, `tool not registered: ${name}`)
  return (await tool.execute(args, { signal: new AbortController().signal })).text
}

describe('mountProfiles', () => {
  it('returns undefined when profiles are off', () => {
    const probe = makeDeps()
    probe.deps.env = { DSH_BROWSER_PROFILES: 'off' }
    expect(mountProfiles(makeMain(), makeProfileServer, () => {}, undefined, probe.deps)).toBeUndefined()
  })

  it('resolve route is exact', () => {
    const { mounted } = mount(makeDeps())
    const fake = toolsContext()
    mounted.mountRoutes(fake.ctx, 'token')
    const [route] = fake.webRegister.mock.calls[0] as unknown as [{ kind: string; path: string; auth: unknown }]
    expect(route.kind).toBe('exact')
    expect(route.path).toBe(RESOLVE)
    expect(typeof route.auth).toBe('function')
    expect(fake.on.mock.calls[0]?.[0]).toBe('webserver/authorize')
  })

  it('create_profile tool copies from template dir only', async () => {
    const probe = makeDeps()
    const { mounted } = mount(probe)
    const fake = toolsContext()
    mounted.registerTools(fake.ctx)
    await run(fake.tools, 'browser_create_profile', { name: 'w', description: 'd' })
    const templatePrefix = `${templateDirFor(HOME)}/`
    expect(probe.template.copies.length).toBeGreaterThan(0)
    expect(probe.template.copies.every(([from]) => from.startsWith(templatePrefix))).toBe(true)
    expect(probe.template.touched.filter((path) => path.startsWith(`${HOME}/browserprofile/default`))).toEqual([])
    expect(probe.spawn).not.toHaveBeenCalled()
  })

  it('dispose closes all browsers and listeners', async () => {
    const probe = makeDeps()
    const { mounted } = mount(probe)
    const fake = toolsContext()
    mounted.registerTools(fake.ctx)
    await run(fake.tools, 'browser_launch', { profile: 'work' })
    expect(probe.log).toEqual([])
    await mounted.dispose()
    expect(probe.log).toEqual(['kill SIGTERM', 'listener close'])
  })

  it('invalid catalog falls back to upstream launch tool with one warning', async () => {
    const probe = makeDeps('{bad')
    const main = makeMain()
    probe.onSpawn.run = () => { main.connected = true }
    const { mounted } = mount(probe, main)
    const fake = toolsContext()
    mounted.registerTools(fake.ctx)
    const first = await run(fake.tools, 'browser_launch', {})
    await run(fake.tools, 'browser_launch', {})
    expect(first).toContain('connected')
    expect(probe.spawn).toHaveBeenCalledTimes(1)
    expect(probe.spawn.mock.calls[0]).toEqual(['/bin/chromium', expect.arrayContaining([`--load-extension=${EXT}`])])
    expect(fake.warn).toHaveBeenCalledTimes(1)
    expect(String(fake.warn.mock.calls[0]?.[0])).toContain('upstream')
  })
})

/** Hermetic ctx for `apply`: records tools, routes and authorize listeners. */
function applyContext() {
  const gateway = {
    wireStream: {
      open: async (): Promise<AsyncIterable<unknown>> => ({
        async *[Symbol.asyncIterator]() { yield { type: 'ready', clientId: 'test', host: { home: '/tmp' } } },
      }),
      failure: (error: unknown) => ({ code: 'internal', message: String(error), details: {} }),
    },
    invoke: async () => undefined,
  }
  const connection = {
    createSharedFetchHandler: () => ({ fetch: async () => new Response('not found', { status: 404 }) }),
    createPeer: () => ({ signal: new AbortController().signal, dispose: async () => {} }),
  }
  const tools = new Map<string, Registered>()
  const labelled = new Map<string, () => unknown>()
  const registerUpgrade = vi.fn(() => () => {})
  const register = vi.fn(() => () => {})
  const on = vi.fn(() => () => {})
  const ctx = {
    webServer: { host: '127.0.0.1', port: 0, registerUpgrade, register },
    tools: { register: (definition: Registered) => { tools.set(definition.name, definition); return () => {} } },
    agents: { get: () => undefined },
    get: (key: string) => (key === 'typertGateway' ? gateway : key === 'connection' ? connection : undefined),
    on,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect: (fn: () => unknown, label?: string) => {
      const disposer = fn()
      if (typeof disposer === 'function' && label !== undefined) labelled.set(label, disposer as () => unknown)
      return disposer as () => void
    },
  } as unknown as Context
  return { ctx, tools, labelled, registerUpgrade, register, on }
}

const APPLY_CONFIG = { token: 'fixed-token', beacon: false, sessionWorkspacePath: '' }

async function applyWith(fake: ReturnType<typeof applyContext>): Promise<void> {
  await applyPlugin(fake.ctx, new Config(APPLY_CONFIG))
}

function registeredPaths(register: ReturnType<typeof vi.fn>): string[] {
  return register.mock.calls.map((call) => (call[0] as { path: string }).path)
}

describe('apply wiring', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    hoisted.deps = undefined
    hoisted.instances.length = 0
    hoisted.devtoolsFlags.length = 0
    hoisted.registerDevtools.mockClear()
    hoisted.devtoolsDisposer.mockClear()
  })

  it('off restores upstream registration', async () => {
    vi.stubEnv('DSH_BROWSER_PROFILES', 'off')
    const fake = applyContext()
    await applyWith(fake)
    expect([...fake.tools.keys()]).toEqual(expect.arrayContaining(['browser_launch', 'browser_close']))
    expect(fake.tools.has('browser_switch_profile')).toBe(false)
    expect(registeredPaths(fake.register)).not.toContain(RESOLVE)
    const [route] = fake.registerUpgrade.mock.calls[0] as unknown as [Record<string, unknown>]
    expect('auth' in route).toBe(false)
    expect(fake.on.mock.calls.map((call) => call[0])).not.toContain('webserver/authorize')
  })

  it('on mode registers profile tools, resolve route and authorize listener', async () => {
    hoisted.deps = makeDeps().deps
    const fake = applyContext()
    await applyWith(fake)
    expect([...fake.tools.keys()]).toEqual(expect.arrayContaining(['browser_switch_profile', 'browser_status', 'browser_create_profile']))
    expect(registeredPaths(fake.register)).toContain(RESOLVE)
    const [route] = fake.registerUpgrade.mock.calls[0] as unknown as [{ auth: unknown }]
    expect(typeof route.auth).toBe('function')
    expect(fake.on.mock.calls.map((call) => call[0])).toContain('webserver/authorize')
  })

  it('apply performs no catalog io', async () => {
    const probe = makeDeps()
    hoisted.deps = probe.deps
    await applyWith(applyContext())
    expect(probe.readCatalog).not.toHaveBeenCalled()
    expect(probe.createExclusive).not.toHaveBeenCalled()
    expect(probe.storeIo).not.toHaveBeenCalled()
  })

  it('devtools sync follows active profile', async () => {
    hoisted.deps = makeDeps().deps
    hoisted.devtoolsFlags.push(true, false)
    const fake = applyContext()
    await applyWith(fake)
    expect(hoisted.registerDevtools).not.toHaveBeenCalled()
    await run(fake.tools, 'browser_launch', { profile: 'work' })
    expect(hoisted.registerDevtools).toHaveBeenCalledTimes(1)
    await run(fake.tools, 'browser_launch', { profile: 'plain' })
    expect(hoisted.devtoolsDisposer).toHaveBeenCalledTimes(1)
    expect(hoisted.registerDevtools).toHaveBeenCalledTimes(1)
  })
})
