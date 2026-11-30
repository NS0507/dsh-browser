import { describe, expect, it, vi } from 'vitest'
import { ProfileError } from '../src/profile-catalog.ts'
import type { BrowserProfile, Catalog } from '../src/profile-catalog.ts'
import { DEFAULT_PORT_RANGE, PORTS_ENV, ProfileStore, parsePortRange } from '../src/profile-store.ts'
import type { PortRange, StoreDeps } from '../src/profile-store.ts'

const PATH = '/home/u/.dsh/browserprofile/browser-profiles.json'
const PID = 4242
const TMP = `${PATH}.${PID}.tmp`

interface Fake {
  deps: StoreDeps
  files: Map<string, string>
  calls: string[]
  logs: string[]
  bindable: Set<number> | 'all'
}

function makeFake(files: Record<string, string> = {}): Fake {
  const state: Fake = {
    deps: undefined as unknown as StoreDeps,
    files: new Map(Object.entries(files)),
    calls: [],
    logs: [],
    bindable: 'all',
  }
  state.deps = {
    readFile: (path) => state.files.get(path),
    writeFile: (path, body) => {
      state.calls.push(`write:${path}`)
      state.files.set(path, body)
    },
    rename: (from, to) => {
      state.calls.push(`rename:${from}:${to}`)
      const body = state.files.get(from)
      if (body !== undefined) state.files.set(to, body)
      state.files.delete(from)
    },
    canBind: async (port) => {
      await Promise.resolve()
      return state.bindable === 'all' || state.bindable.has(port)
    },
    log: (message) => {
      state.logs.push(message)
    },
    pid: PID,
  }
  return state
}

function fileCatalog(profiles: BrowserProfile[]): Catalog {
  return { profiles, source: { kind: 'file', path: PATH } }
}

function profile(name: string, extra: Partial<BrowserProfile> = {}): BrowserProfile {
  return { name, description: name, userDataDir: `/d/${name}`, ...extra }
}

function makeStore(profiles: BrowserProfile[], fake: Fake, range: PortRange = DEFAULT_PORT_RANGE): ProfileStore {
  return new ProfileStore(fileCatalog(profiles), fake.deps, range)
}

describe('parsePortRange', () => {
  it('parses DSH_BROWSER_PROFILE_PORTS', () => {
    expect(parsePortRange({ [PORTS_ENV]: '62000-62010' })).toEqual({ min: 62000, max: 62010 })
    expect(() => parsePortRange({ [PORTS_ENV]: 'x' })).toThrow(ProfileError)
    try {
      parsePortRange({ [PORTS_ENV]: 'x' })
      expect.unreachable()
    } catch (error) {
      expect((error as ProfileError).code).toBe('catalog-invalid')
    }
    expect(parsePortRange({})).toEqual(DEFAULT_PORT_RANGE)
    expect(parsePortRange({ [PORTS_ENV]: '  ' })).toEqual(DEFAULT_PORT_RANGE)
    expect(DEFAULT_PORT_RANGE).toEqual({ min: 61000, max: 64999 })
  })

  it.each(['5-3', '0-10', '1-65536', '61000', '61000-', '-5', 'a-b', '1-2-3'])('rejects malformed range %s', (value) => {
    expect(() => parsePortRange({ [PORTS_ENV]: value })).toThrowError(expect.objectContaining({ code: 'catalog-invalid' }))
  })

  it('accepts boundary ranges', () => {
    expect(parsePortRange({ [PORTS_ENV]: '1-65535' })).toEqual({ min: 1, max: 65535 })
    expect(parsePortRange({ [PORTS_ENV]: ' 7-7 ' })).toEqual({ min: 7, max: 7 })
  })
})

describe('ProfileStore.assignPort', () => {
  it('assigns first free port in range', async () => {
    const fake = makeFake()
    const store = makeStore([profile('a')], fake)
    expect(await store.assignPort('a')).toBe(61000)
    expect(store.get('a')?.port).toBe(61000)
  })

  it('keeps saved port when bindable', async () => {
    const fake = makeFake()
    const store = makeStore([profile('a', { port: 61005 })], fake)
    expect(await store.assignPort('a')).toBe(61005)
    expect(fake.calls).toEqual([])
    expect(fake.logs).toEqual([])
  })

  it('reassigns when taken and logs one line', async () => {
    const fake = makeFake()
    fake.bindable = new Set([61000, 61001])
    const store = makeStore([profile('a', { port: 61005 })], fake)
    const port = await store.assignPort('a')
    expect(port).toBe(61000)
    expect(fake.logs).toHaveLength(1)
    expect(fake.logs[0]).toContain('61005')
    expect(fake.logs[0]).toContain('61000')
    expect(fake.calls).toContain(`rename:${TMP}:${PATH}`)
  })

  it('drops legacy port outside range', async () => {
    const fake = makeFake()
    const store = makeStore([profile('a', { port: 3101 })], fake)
    const port = await store.assignPort('a')
    expect(port).toBe(61000)
    expect(fake.logs).toHaveLength(1)
    expect(fake.logs[0]).toContain('3101')
  })

  it('never reuses another profile port', async () => {
    const fake = makeFake()
    const store = makeStore([profile('a'), profile('b', { port: 61000 })], fake)
    expect(await store.assignPort('a')).toBe(61001)
    expect(store.get('b')?.port).toBe(61000)
  })

  it('concurrent assignPort for two profiles yields distinct ports', async () => {
    const fake = makeFake()
    const store = makeStore([profile('a'), profile('b')], fake)
    const ports = await Promise.all([store.assignPort('a'), store.assignPort('b')])
    expect(ports).toEqual([61000, 61001])
  })

  it('throws port-unavailable when range exhausted', async () => {
    const fake = makeFake()
    fake.bindable = new Set()
    const store = makeStore([profile('a')], fake, { min: 61000, max: 61000 })
    await expect(store.assignPort('a')).rejects.toMatchObject({ code: 'port-unavailable' })
  })

  it('keeps serialising after a rejected assignPort', async () => {
    const fake = makeFake()
    fake.bindable = new Set()
    const store = makeStore([profile('a'), profile('b')], fake, { min: 61000, max: 61001 })
    const first = store.assignPort('a')
    const second = store.assignPort('nope')
    const third = store.assignPort('b')
    await expect(first).rejects.toMatchObject({ code: 'port-unavailable' })
    await expect(second).rejects.toMatchObject({ code: 'unknown-profile' })
    await expect(third).rejects.toMatchObject({ code: 'port-unavailable' })
    fake.bindable = 'all'
    expect(await store.assignPort('b')).toBe(61000)
  })

  it('skips ports of other profiles inside the range when scanning', async () => {
    const fake = makeFake()
    const store = makeStore([profile('a'), profile('b', { port: 61001 }), profile('c', { port: 61002 })], fake)
    expect(await store.assignPort('a')).toBe(61000)
    expect(await store.assignPort('a')).toBe(61000)
    expect(fake.logs).toEqual([])
  })

  it('rejects unknown profile with unknown-profile', async () => {
    const store = makeStore([profile('a')], makeFake())
    await expect(store.assignPort('nope')).rejects.toMatchObject({ code: 'unknown-profile' })
  })
})

describe('ProfileStore.persist', () => {
  it('persist merges by name after re-read', () => {
    const disk = JSON.stringify({ extra: 1, profiles: [{ name: 'a', description: 'old', userDataDir: '/d/a', note: 'keep' }, { name: 'z', description: 'z', userDataDir: '/d/z' }] })
    const fake = makeFake({ [PATH]: disk })
    const store = makeStore([profile('a', { port: 61002 })], fake)
    store.persist()
    const written = JSON.parse(fake.files.get(PATH) ?? '{}') as { extra: number; profiles: Array<Record<string, unknown>> }
    expect(written.extra).toBe(1)
    expect(written.profiles.map((item) => item.name)).toEqual(['a', 'z'])
    expect(written.profiles[0]).toMatchObject({ name: 'a', port: 61002, note: 'keep' })
  })

  it('writes tmp then renames', async () => {
    const fake = makeFake()
    const store = makeStore([profile('a')], fake)
    await store.assignPort('a')
    expect(fake.calls).toEqual([`write:${TMP}`, `rename:${TMP}:${PATH}`])
  })

  it('inline source keeps port in memory only', async () => {
    const fake = makeFake()
    const store = new ProfileStore({ profiles: [profile('a')], source: { kind: 'inline' } }, fake.deps, DEFAULT_PORT_RANGE)
    await store.assignPort('a')
    expect(fake.calls).toEqual([])
    expect(store.get('a')?.port).toBe(61000)
  })

  it('throws catalog-invalid and writes nothing when the disk file is not JSON', () => {
    const fake = makeFake({ [PATH]: '{oops' })
    const store = makeStore([profile('a')], fake)
    expect(() => store.persist()).toThrowError(expect.objectContaining({ code: 'catalog-invalid' }))
    expect(fake.calls).toEqual([])
  })

  it('upgrades a bare array catalog on disk to the object form', () => {
    const fake = makeFake({ [PATH]: JSON.stringify([{ name: 'z', description: 'z', userDataDir: '/d/z' }]) })
    makeStore([profile('a')], fake).persist()
    const written = JSON.parse(fake.files.get(PATH) ?? '{}') as { profiles: Array<{ name: string }> }
    expect(written.profiles.map((item) => item.name)).toEqual(['z', 'a'])
  })

  it('two stores on the same file do not lose each other profiles', () => {
    const fake = makeFake()
    const first = makeStore([profile('a')], fake)
    const second = makeStore([profile('b')], fake)
    first.persist()
    second.persist()
    const names = (JSON.parse(fake.files.get(PATH) ?? '{}') as { profiles: Array<{ name: string }> }).profiles.map((item) => item.name)
    expect(names).toEqual(['a', 'b'])
  })
})

describe('ProfileStore catalog access', () => {
  it('addProfile rejects existing and invalid names', () => {
    const fake = makeFake()
    const store = makeStore([profile('a')], fake)
    expect(() => store.addProfile(profile('a'))).toThrowError(expect.objectContaining({ code: 'exists' }))
    expect(() => store.addProfile(profile('Bad Name'))).toThrowError(expect.objectContaining({ code: 'invalid-name' }))
    expect(() => store.addProfile(profile('_template'))).toThrowError(expect.objectContaining({ code: 'invalid-name' }))
    store.addProfile(profile('b'))
    expect(store.list().map((item) => item.name)).toEqual(['a', 'b'])
    expect(fake.calls).toEqual([`write:${TMP}`, `rename:${TMP}:${PATH}`])
  })

  it('defaultProfile prefers default flag then first', () => {
    const fake = makeFake()
    expect(makeStore([profile('a'), profile('b', { default: true })], fake).defaultProfile()?.name).toBe('b')
    expect(makeStore([profile('a'), profile('b')], fake).defaultProfile()?.name).toBe('a')
    expect(makeStore([], fake).defaultProfile()).toBeUndefined()
    expect(vi.isMockFunction(fake.deps.log)).toBe(false)
  })
})
