import { dirname } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ProfileError } from '../src/profile-catalog.ts'
import type { BrowserProfile, Catalog } from '../src/profile-catalog.ts'
import type { SpawnedProcess } from '../src/launch-tool.ts'
import {
  chooseProfileName,
  closeAllProfiles,
  closeOneProfile,
  createProfileFromTemplate,
  createProfileLaunchState,
  isOwnedByDsh,
  openProfile,
  profilePanelArgs,
  profileStartArgs,
} from '../src/profile-launch.ts'
import type { ProfileLaunchDeps } from '../src/profile-launch.ts'
import { KILL_GRACE_MS, KILL_POLL_MS } from '../src/profile-lock.ts'
import type { LockDeps } from '../src/profile-lock.ts'
import { ProfileRouter } from '../src/profile-bridge.ts'
import type { ListenerHandle, ListenerDeps } from '../src/profile-bridge.ts'
import type { BridgeServer } from '../src/server.ts'
import type { KillPolicy, OpenContext } from '../src/profile-launch.ts'
import { DEFAULT_PORT_RANGE, ProfileStore } from '../src/profile-store.ts'
import type { StoreDeps } from '../src/profile-store.ts'
import { REPO_TEMPLATE_DIR } from '../src/profile-template.ts'
import type { TemplateFs } from '../src/profile-template.ts'

const HOME = '/h'
const TEMPLATE = '/h/browserprofile/_template'
const SETTINGS = { browserBin: '', extensionDir: '/ext', profile: '' }

function profile(name: string, extra: Partial<BrowserProfile> = {}): BrowserProfile {
  return { name, description: name, userDataDir: `${HOME}/browserprofile/${name}`, ...extra }
}

function storeDeps(): StoreDeps {
  return {
    readFile: () => undefined,
    writeFile: () => {},
    rename: () => {},
    canBind: async () => true,
    log: () => {},
    pid: 1,
  }
}

function makeStore(profiles: BrowserProfile[]): ProfileStore {
  const catalog: Catalog = { profiles, source: { kind: 'inline' } }
  return new ProfileStore(catalog, storeDeps(), DEFAULT_PORT_RANGE)
}

interface FakeFs {
  fs: TemplateFs
  files: Map<string, string>
  dirs: Set<string>
  touched: string[]
  copies: Array<[string, string]>
}

function makeFs(seed: Record<string, string>): FakeFs {
  const repoSources: Record<string, string> = {
    [`${REPO_TEMPLATE_DIR}/Default/Preferences`]: '{}',
    [`${REPO_TEMPLATE_DIR}/First Run`]: '',
  }
  const files = new Map<string, string>(Object.entries({ ...repoSources, ...seed }))
  const dirs = new Set<string>(['/'])
  const touched: string[] = []
  const copies: Array<[string, string]> = []
  const addDirs = (path: string): void => {
    for (let dir = dirname(path); dir !== '/' && !dirs.has(dir); dir = dirname(dir)) dirs.add(dir)
  }
  for (const path of files.keys()) addDirs(path)
  const fs: TemplateFs = {
    readFile: (path) => { touched.push(path); return files.get(path) },
    writeFile: (path, body) => { touched.push(path); addDirs(path); files.set(path, body) },
    mkdirp: (path) => { touched.push(path); dirs.add(path); addDirs(path) },
    removeTree: (path) => {
      touched.push(path)
      for (const key of [...files.keys()]) if (key === path || key.startsWith(`${path}/`)) files.delete(key)
      for (const dir of [...dirs]) if (dir === path || dir.startsWith(`${path}/`)) dirs.delete(dir)
    },
    exists: (path) => { touched.push(path); return files.has(path) || dirs.has(path) },
    listDir: (path) => {
      touched.push(path)
      const names = new Set<string>()
      for (const key of [...files.keys(), ...dirs]) if (key !== path && dirname(key) === path) names.add(key.slice(path.length + 1))
      return [...names]
    },
    isDirectory: (path) => { touched.push(path); return dirs.has(path) },
    copyFile: (from, to) => {
      touched.push(from, to)
      copies.push([from, to])
      const body = files.get(from)
      if (body === undefined) throw new Error(`missing ${from}`)
      addDirs(to)
      files.set(to, body)
    },
  }
  return { fs, files, dirs, touched, copies }
}

function makeProc(): SpawnedProcess & { kill: ReturnType<typeof vi.fn> } {
  let running = true
  return { pid: 9, alive: () => running, kill: vi.fn(() => { running = false }) }
}

function makeDeps(fake: FakeFs, lock?: LockDeps): ProfileLaunchDeps & { spawn: ReturnType<typeof vi.fn> } {
  const spawn = vi.fn(() => makeProc())
  return {
    spawn,
    launch: {
      spawn,
      findBinary: () => '/usr/bin/chromium',
      extensionExists: () => true,
      sleep: async () => {},
      settleMs: 0,
    },
    lock: lock ?? (undefined as never),
    template: fake.fs,
    realpath: (path) => path,
    exists: (path) => fake.fs.exists(path),
    log: () => {},
  } as ProfileLaunchDeps & { spawn: ReturnType<typeof vi.fn> }
}

function codeOf(run: () => Promise<unknown>): Promise<string | undefined> {
  return run().then(
    () => undefined,
    (error: unknown) => (error instanceof ProfileError ? error.code : `other:${String(error)}`),
  )
}

describe('profile-launch', () => {
  it('chooses profile by param, active, default, first, then creates default', () => {
    const store = makeStore([profile('a'), profile('b', { default: true }), profile('c')])
    expect(chooseProfileName('c', store, 'a')).toEqual({ name: 'c', create: false })
    expect(chooseProfileName(undefined, store, 'a')).toEqual({ name: 'a', create: false })
    expect(chooseProfileName(undefined, store, undefined)).toEqual({ name: 'b', create: false })
    expect(chooseProfileName(undefined, makeStore([profile('x'), profile('y')]), undefined)).toEqual({ name: 'x', create: false })
    expect(chooseProfileName(undefined, makeStore([]), undefined)).toEqual({ name: 'default', create: true })
  })

  it('start args include load-extension and profile-directory', () => {
    const args = profileStartArgs(profile('p', { userDataDir: '/u', profileDirectory: 'P' }), SETTINGS)
    expect(args).toContain('--load-extension=/ext')
    expect(args).toContain('--user-data-dir=/u')
    expect(args).toContain('--profile-directory=P')
    expect(profileStartArgs(profile('p', { userDataDir: '/u' }), SETTINGS).some(arg => arg.startsWith('--profile-directory'))).toBe(false)
  })

  it('panel args carry only ?profile=', () => {
    const args = profilePanelArgs(profile('work', { userDataDir: '/u', profileDirectory: 'P' }), SETTINGS)
    const url = args[args.length - 1] ?? ''
    expect(url.endsWith('panel/index.html?profile=work')).toBe(true)
    expect(args.join(' ')).not.toContain('bridge=')
    expect(args).toContain('--user-data-dir=/u')
    expect(args).toContain('--profile-directory=P')
  })

  it('owned or pending counts as dsh-owned', () => {
    const state = createProfileLaunchState()
    expect(isOwnedByDsh(state, '/u')).toBe(false)
    state.pending.add('/u')
    expect(isOwnedByDsh(state, '/u')).toBe(true)
    state.pending.delete('/u')
    state.owned.set('/u', { profile: 'p', process: makeProc() })
    expect(isOwnedByDsh(state, '/u')).toBe(true)
  })

  it('closeOneProfile terminates only the requested browser', async () => {
    const state = createProfileLaunchState()
    const bob = makeProc()
    const alice = makeProc()
    state.owned.set('/bob', { profile: 'bob', process: bob })
    state.owned.set('/alice', { profile: 'alice', process: alice })
    const deps = makeDeps(makeFs({}))
    expect(await closeOneProfile(state, '/bob', deps)).toBe(true)
    expect(bob.kill).toHaveBeenCalledWith('SIGTERM')
    expect(alice.kill).not.toHaveBeenCalled()
    expect([...state.owned.keys()]).toEqual(['/alice'])
    expect(await closeOneProfile(state, '/bob', deps)).toBe(false)
  })

  it('closeAllProfiles terminates every owned browser', async () => {
    const state = createProfileLaunchState()
    const first = makeProc()
    const second = makeProc()
    state.owned.set('/a', { profile: 'a', process: first })
    state.owned.set('/b', { profile: 'b', process: second })
    const closed = await closeAllProfiles(state, makeDeps(makeFs({})))
    expect(closed).toBe(2)
    expect(first.kill).toHaveBeenCalledWith('SIGTERM')
    expect(second.kill).toHaveBeenCalledWith('SIGTERM')
    expect(state.owned.size).toBe(0)
  })

  it('closeAllProfiles escalates to SIGKILL after grace without real waiting', async () => {
    const state = createProfileLaunchState()
    const stubborn: SpawnedProcess & { kill: ReturnType<typeof vi.fn> } = { pid: 7, alive: () => true, kill: vi.fn() }
    state.owned.set('/s', { profile: 's', process: stubborn })
    const deps = makeDeps(makeFs({}))
    const sleeps: number[] = []
    deps.launch.sleep = async (ms) => { sleeps.push(ms) }
    expect(await closeAllProfiles(state, deps)).toBe(1)
    expect(stubborn.kill.mock.calls.map(call => call[0])).toEqual(['SIGTERM', 'SIGKILL'])
    expect(sleeps.length).toBe(KILL_GRACE_MS / KILL_POLL_MS)
  }, 1000)

  it('closeAllProfiles still closes the rest and clears owned when one kill throws', async () => {
    const state = createProfileLaunchState()
    const broken: SpawnedProcess = { pid: 1, alive: () => true, kill: () => { throw new Error('ESRCH') } }
    const healthy = makeProc()
    state.owned.set('/a', { profile: 'a', process: broken })
    state.owned.set('/b', { profile: 'b', process: healthy })
    const deps = makeDeps(makeFs({}))
    deps.launch.sleep = async () => {}
    expect(await closeAllProfiles(state, deps)).toBe(2)
    expect(healthy.kill).toHaveBeenCalledWith('SIGTERM')
    expect(state.owned.size).toBe(0)
  }, 1000)

  it('createProfileFromTemplate copies from template only and does not spawn', async () => {
    const fake = makeFs({
      '/ext/manifest.json': JSON.stringify({ name: 'x', version: '1' }),
      '/h/browserprofile/default/Default/Cookies': 'secret',
    })
    const deps = makeDeps(fake)
    const store = makeStore([profile('default', { default: true })])
    const result = await createProfileFromTemplate({ name: 'w', description: 'd' }, { store, deps, settings: SETTINGS, dshHome: HOME })
    expect(fake.copies.length).toBeGreaterThan(0)
    expect(fake.copies.filter(([, to]) => !to.startsWith(`${TEMPLATE}/`)).every(([from]) => from.startsWith(`${TEMPLATE}/`))).toBe(true)
    expect(fake.touched.some(path => path.startsWith('/h/browserprofile/default'))).toBe(false)
    expect(store.get('w')?.userDataDir).toBe('/h/browserprofile/w')
    expect(deps.spawn).not.toHaveBeenCalled()
    expect(result.port).toBeGreaterThanOrEqual(DEFAULT_PORT_RANGE.min)
    expect(result.port).toBeLessThanOrEqual(DEFAULT_PORT_RANGE.max)
  })

  it('template dir stays byte-identical and the new profile gets its identity', async () => {
    const fake = makeFs({ '/ext/manifest.json': JSON.stringify({ name: 'x', version: '1' }) })
    const deps = makeDeps(fake)
    const store = makeStore([])
    const ctx = { store, deps, settings: SETTINGS, dshHome: HOME }
    await createProfileFromTemplate({ name: 'bob', description: 'd' }, ctx)
    const snapshot = (): string[] => [...fake.files].filter(([path]) => path.startsWith(`${TEMPLATE}/`) || path.startsWith(REPO_TEMPLATE_DIR)).sort().map(([path, body]) => `${path}=${body}`)
    const before = snapshot()
    await createProfileFromTemplate({ name: 'alice', description: 'd' }, ctx)
    expect(snapshot()).toEqual(before)
    expect(before.some(line => line.includes('Bob') || line.includes('bob'))).toBe(false)
    const bob = JSON.parse(fake.files.get('/h/browserprofile/bob/Default/Preferences') ?? '{}').profile
    const alice = JSON.parse(fake.files.get('/h/browserprofile/alice/Default/Preferences') ?? '{}').profile
    expect(bob.name).toBe('bob')
    expect(alice.name).toBe('alice')
    expect(bob.avatar_index).not.toBe(alice.avatar_index)
  })

  it('createProfileFromTemplate rejects existing name before copying', async () => {
    const fake = makeFs({ '/ext/manifest.json': JSON.stringify({ name: 'x', version: '1' }) })
    const deps = makeDeps(fake)
    const store = makeStore([profile('default', { default: true })])
    const ctx = { store, deps, settings: SETTINGS, dshHome: HOME }
    expect(await codeOf(() => createProfileFromTemplate({ name: 'default', description: 'd' }, ctx))).toBe('exists')
    expect(fake.copies).toEqual([])
    expect(await codeOf(() => createProfileFromTemplate({ name: '_template', description: 'd' }, ctx))).toBe('invalid-name')
    expect(fake.copies).toEqual([])
    expect(store.list().length).toBe(1)
  })

  describe('openProfile', () => {
    const HOST = 'kali'
    const OWN_UID = 1000
    const ALLOWED: KillPolicy = { allowed: true, source: 'env' }

    interface Rig {
      ctx: OpenContext
      fake: FakeFs
      store: ProfileStore
      router: ProfileRouter
      spawn: ReturnType<typeof vi.fn>
      connected: Set<string>
      procs: Array<SpawnedProcess & { kill: ReturnType<typeof vi.fn> }>
      lock: LockDeps & { kill: ReturnType<typeof vi.fn> }
    }

    interface RigOptions {
      profiles?: BrowserProfile[]
      files?: Record<string, string>
      lockedPid?: number
      killPolicy?: KillPolicy
      connectOnPanel?: boolean
      mainConnected?: boolean
      timeoutMs?: number
    }

    function makeLock(lockedPid: number | undefined): LockDeps & { kill: ReturnType<typeof vi.fn> } {
      let pid = lockedPid
      return {
        readlink: () => (pid === undefined ? undefined : `${HOST}-${pid}`),
        hostname: () => HOST,
        pidAlive: (candidate: number) => pid === candidate,
        procComm: () => 'chromium',
        procUid: () => OWN_UID,
        procStartTime: () => '9001',
        uid: () => OWN_UID,
        kill: vi.fn(() => { pid = undefined }),
        sleep: async () => {},
        log: () => {},
      }
    }

    function makeRouter(connected: Set<string>, mainConnected: boolean): ProfileRouter {
      const main = { hasConnection: () => mainConnected } as unknown as BridgeServer
      const listener: ListenerDeps = {
        listen: async (port): Promise<ListenerHandle> => ({ port, close: async () => {} }),
      }
      return new ProfileRouter(main, {
        listener,
        makeServer: (name) => ({
          hasConnection: () => connected.has(name),
          devToolsSupported: () => false,
          close: async () => {},
        }) as unknown as BridgeServer,
        onActiveChange: () => {},
      })
    }

    function makeRig(options: RigOptions = {}): Rig {
      const fake = makeFs({ '/ext/manifest.json': JSON.stringify({ name: 'x', version: '1' }), ...(options.files ?? {}) })
      const connected = new Set<string>()
      const procs: Rig['procs'] = []
      const lock = makeLock(options.lockedPid)
      const deps = makeDeps(fake, lock)
      const spawn = vi.fn((_bin: string, args: string[]) => {
        const proc = makeProc()
        procs.push(proc)
        const name = /\?profile=([^&]+)$/.exec(args[args.length - 1] ?? '')?.[1]
        if (name !== undefined && options.connectOnPanel !== false) connected.add(name)
        return proc
      })
      deps.launch.spawn = spawn
      deps.spawn = spawn
      const store = makeStore(options.profiles ?? [profile('a', { default: true })])
      const router = makeRouter(connected, options.mainConnected === true)
      const ctx: OpenContext = {
        store,
        router,
        state: createProfileLaunchState(),
        deps,
        settings: SETTINGS,
        dshHome: HOME,
        killPolicy: options.killPolicy ?? ALLOWED,
        signal: new AbortController().signal,
        timeoutMs: options.timeoutMs ?? 1000,
      }
      return { ctx, fake, store, router, spawn, connected, procs, lock }
    }

    const phaseOne = (rig: Rig): number => rig.spawn.mock.calls.filter(([, args]) => (args as string[]).includes('about:blank')).length

    it('connected profile only switches active', async () => {
      const rig = makeRig()
      await rig.router.open('a', 61000)
      rig.connected.add('a')
      const result = await openProfile('a', rig.ctx)
      expect(result.outcome).toBe('switched')
      expect(result.profile).toBe('a')
      expect(rig.spawn).not.toHaveBeenCalled()
      expect(rig.router.activeName()).toBe('a')
    })

    it('openProfile on an open profile reuses its port', async () => {
      const rig = makeRig()
      await rig.router.open('a', 61555)
      rig.connected.add('a')
      const assign = vi.spyOn(rig.store, 'assignPort')
      await openProfile('a', rig.ctx)
      rig.connected.delete('a')
      const relaunch = await openProfile('a', rig.ctx)
      expect(relaunch.outcome).toBe('launched')
      expect(assign).not.toHaveBeenCalled()
      expect(rig.router.get('a')?.port).toBe(61555)
    })

    it('assignPort still called when profile has no listener', async () => {
      const rig = makeRig()
      const assign = vi.spyOn(rig.store, 'assignPort')
      await openProfile('a', rig.ctx)
      expect(assign).toHaveBeenCalledWith('a')
      expect(rig.router.get('a')?.port).toBe(await rig.store.assignPort('a'))
    })

    it('opens listener before spawn', async () => {
      const rig = makeRig()
      const order: string[] = []
      const realOpen = rig.router.open.bind(rig.router)
      rig.router.open = (name, port) => { order.push('open'); return realOpen(name, port) }
      const realSpawn = rig.spawn.getMockImplementation()
      rig.spawn.mockImplementation((bin: string, args: string[]) => { order.push('spawn'); return realSpawn?.(bin, args) })
      await openProfile('a', rig.ctx)
      expect(order[0]).toBe('open')
      expect(order.slice(0, 3)).toEqual(['open', 'spawn', 'spawn'])
    })

    it('succeeds only when profile server connects', async () => {
      const rig = makeRig({ mainConnected: true, connectOnPanel: false, timeoutMs: 1500 })
      expect(await codeOf(() => openProfile('a', rig.ctx))).toBe('launch-failed')
      expect(rig.router.get('a')?.server.hasConnection()).toBe(false)
    })

    it('failed open kills new browser and restores active', async () => {
      const rig = makeRig({ profiles: [profile('old'), profile('a')], connectOnPanel: false })
      rig.router.setActive('old')
      expect(await codeOf(() => openProfile('a', rig.ctx))).toBe('launch-failed')
      const first = rig.procs[0]
      expect(first?.kill).toHaveBeenCalledWith('SIGTERM')
      expect(rig.ctx.state.owned.size).toBe(0)
      expect(rig.ctx.state.pending.size).toBe(0)
      expect(rig.router.activeName()).toBe('old')
    })

    it('closing or losing one profile browser never signals another profile browser', async () => {
      const rig = makeRig({ profiles: [profile('a'), profile('b')] })
      await openProfile('a', rig.ctx)
      const alice = [...rig.ctx.state.owned.values()].find((owned) => owned.profile === 'a')
      expect(alice).toBeDefined()
      const realSpawn = rig.spawn.getMockImplementation()
      rig.spawn.mockImplementation((bin: string, args: string[]) => {
        const proc = realSpawn?.(bin, args) as SpawnedProcess
        if (/\?profile=b$/.test(args[args.length - 1] ?? '')) rig.connected.delete('b')
        return proc
      })
      expect(await codeOf(() => openProfile('b', rig.ctx))).toBe('launch-failed')
      expect(alice?.process.kill).not.toHaveBeenCalled()
      expect(alice?.process.alive()).toBe(true)
      expect([...rig.ctx.state.owned.values()].map((owned) => owned.profile)).toEqual(['a'])
      expect(rig.router.get('a')?.server.hasConnection()).toBe(true)
    })

    it('panel spawn failure after phase one still kills the new browser and restores active', async () => {
      const rig = makeRig({ profiles: [profile('old'), profile('a')] })
      rig.router.setActive('old')
      const realSpawn = rig.spawn.getMockImplementation()
      rig.spawn.mockImplementation((bin: string, args: string[]) => {
        if (!args.includes('about:blank')) throw new Error('spawn exploded')
        return realSpawn?.(bin, args)
      })
      await expect(openProfile('a', rig.ctx)).rejects.toThrow('spawn exploded')
      expect(rig.procs[0]?.kill).toHaveBeenCalledWith('SIGTERM')
      expect(rig.ctx.state.owned.size).toBe(0)
      expect(rig.ctx.state.pending.size).toBe(0)
      expect(rig.router.activeName()).toBe('old')
    })

    it('external lock refused with pid and guidance', async () => {
      const rig = makeRig({
        files: { '/h/browserprofile/a/Default/Preferences': '{}' },
        lockedPid: 77,
        killPolicy: { allowed: false, source: 'env', reason: 'not permitted' },
      })
      let message = ''
      const code = await codeOf(async () => {
        try {
          await openProfile('a', rig.ctx)
        } catch (error) {
          message = error instanceof Error ? error.message : ''
          throw error
        }
      })
      expect(code).toBe('locked-external')
      expect(message).toContain('77')
      expect(message).toContain('/h/browserprofile/a')
      expect(message).toContain('DSH_BROWSER_KILL_EXTERNAL')
      expect(rig.spawn).not.toHaveBeenCalled()
    })

    it('external lock terminated when policy allows', async () => {
      const rig = makeRig({ files: { '/h/browserprofile/a/Default/Preferences': '{}' }, lockedPid: 77 })
      const spawnsAtKill: number[] = []
      rig.lock.kill.mockImplementationOnce(() => { spawnsAtKill.push(rig.spawn.mock.calls.length) })
      rig.lock.pidAlive = () => spawnsAtKill.length === 0
      const result = await openProfile('a', rig.ctx)
      expect(rig.lock.kill).toHaveBeenCalledWith(77, 'SIGTERM')
      expect(spawnsAtKill).toEqual([0])
      expect(result.outcome).toBe('launched')
    })

    it('orphan lock ignored', async () => {
      const rig = makeRig({ files: { '/h/browserprofile/a/Default/Preferences': '{}' }, lockedPid: 77 })
      rig.lock.pidAlive = () => false
      const result = await openProfile('a', rig.ctx)
      expect(result.outcome).toBe('launched')
      expect(rig.lock.kill).not.toHaveBeenCalled()
      expect(phaseOne(rig)).toBe(1)
    })

    it('lock owned by dsh is not external', async () => {
      const rig = makeRig({
        files: { '/h/browserprofile/a/Default/Preferences': '{}' },
        lockedPid: 77,
        killPolicy: { allowed: false, source: 'env', reason: 'no' },
      })
      rig.ctx.state.owned.set('/h/browserprofile/a', { profile: 'a', process: makeProc() })
      const result = await openProfile('a', rig.ctx)
      expect(result.outcome).toBe('launched')
      expect(rig.lock.kill).not.toHaveBeenCalled()
    })

    it('pending is set before first spawn', async () => {
      const rig = makeRig()
      const seen: boolean[] = []
      const realSpawn = rig.spawn.getMockImplementation()
      rig.spawn.mockImplementation((bin: string, args: string[]) => {
        if (args.includes('about:blank')) seen.push(isOwnedByDsh(rig.ctx.state, '/h/browserprofile/a'))
        return realSpawn?.(bin, args)
      })
      await openProfile('a', rig.ctx)
      expect(seen).toEqual([true])
      expect(rig.ctx.state.pending.size).toBe(0)
      expect(rig.ctx.state.owned.has('/h/browserprofile/a')).toBe(true)
    })

    it('serialized through exclusive', async () => {
      const rig = makeRig()
      const results = await Promise.all([openProfile('a', rig.ctx), openProfile('a', rig.ctx)])
      expect(phaseOne(rig)).toBe(1)
      expect(results.map(result => result.outcome)).toEqual(['launched', 'already-connected'])
    })

    it('copies template when userDataDir missing', async () => {
      const rig = makeRig()
      await openProfile('a', rig.ctx)
      expect(rig.fake.copies.length).toBeGreaterThan(0)
      expect(rig.fake.copies.filter(([, to]) => !to.startsWith(`${TEMPLATE}/`)).every(([from]) => from.startsWith(`${TEMPLATE}/`))).toBe(true)
      expect(rig.fake.files.has('/h/browserprofile/a/Default/Preferences')).toBe(true)
    })

    it('default is created from template, not from another profile', async () => {
      const rig = makeRig({
        profiles: [profile('default', { default: true }), profile('work')],
        files: {
          '/h/browserprofile/work/Default/Cookies': 'c',
          '/h/browserprofile/work/Default/History': 'h',
        },
      })
      const result = await openProfile(undefined, rig.ctx)
      expect(result.profile).toBe('default')
      expect(rig.fake.copies.length).toBeGreaterThan(0)
      expect(rig.fake.copies.filter(([, to]) => !to.startsWith(`${TEMPLATE}/`)).every(([from]) => from.startsWith(`${TEMPLATE}/`))).toBe(true)
      expect(rig.fake.touched.some(path => path.startsWith('/h/browserprofile/work') || path.includes('.config/chromium'))).toBe(false)
      expect(rig.fake.files.has('/h/browserprofile/default/Default/Cookies')).toBe(false)
      expect(rig.fake.files.has('/h/browserprofile/default/Default/History')).toBe(false)
    })

    it('existing userDataDir is used as is', async () => {
      const rig = makeRig({ files: { '/h/browserprofile/a/Default/Preferences': '{}' } })
      await openProfile('a', rig.ctx)
      expect(rig.fake.copies).toEqual([])
      expect(rig.fake.touched.some(path => path.startsWith(TEMPLATE))).toBe(false)
    })

    const STATE_A = '/h/browserprofile/a/Local State'
    const DEFAULT_STATE = JSON.stringify({ profile: { info_cache: { Default: { name: 'Your Chromium', avatar_icon: 'chrome://theme/IDR_PROFILE_AVATAR_26', is_using_default_name: true, is_using_default_avatar: true } } } })

    it('launch patches a default-identity profile before spawning', async () => {
      const rig = makeRig({ files: { '/h/browserprofile/a/Default/Preferences': '{}', [STATE_A]: DEFAULT_STATE } })
      let patchedAtSpawn = ''
      rig.spawn.mockImplementationOnce(() => { patchedAtSpawn = rig.fake.files.get(STATE_A) ?? ''; return makeProc() })
      await openProfile('a', rig.ctx)
      expect(JSON.parse(patchedAtSpawn).profile.info_cache.Default.name).toBe('a')
    })

    it('running profile is not patched', async () => {
      const rig = makeRig({ files: { '/h/browserprofile/a/Default/Preferences': '{}', [STATE_A]: DEFAULT_STATE } })
      rig.ctx.state.owned.set('/h/browserprofile/a', { profile: 'a', process: makeProc() })
      await openProfile('a', rig.ctx)
      expect(rig.fake.files.get(STATE_A)).toBe(DEFAULT_STATE)
    })

    it('start and panel args carry the same per-profile window class', () => {
      const p = profile('bob', { userDataDir: '/u' })
      expect(profileStartArgs(p, SETTINGS)).toContain('--class=dsh-bob')
      expect(profilePanelArgs(p, SETTINGS)).toContain('--class=dsh-bob')
    })

    it('refuses to launch the template dir', async () => {
      const rig = makeRig({ profiles: [profile('t', { userDataDir: TEMPLATE })], files: { [`${TEMPLATE}/Default/Preferences`]: '{}' } })
      expect(await codeOf(() => openProfile('t', rig.ctx))).toBe('template-invalid')
      expect(rig.spawn).not.toHaveBeenCalled()
    })

    it('rejects an unknown requested profile and creates default when catalog is empty', async () => {
      const rig = makeRig()
      expect(await codeOf(() => openProfile('nope', rig.ctx))).toBe('unknown-profile')
      const empty = makeRig({ profiles: [] })
      const result = await openProfile(undefined, empty.ctx)
      expect(result.profile).toBe('default')
      expect(empty.store.get('default')?.userDataDir).toBe('/h/browserprofile/default')
    })

    it.todo('user-opened browser: switch_profile adopts running browser without kill')
  })
})
