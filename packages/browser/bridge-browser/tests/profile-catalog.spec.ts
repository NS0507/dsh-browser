import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CATALOG_FILE,
  DEFAULT_PROFILE_NAME,
  ProfileError,
  PROFILE_ROOT_DIR,
  TEMPLATE_DIR_NAME,
  defaultCatalogDeps,
  isValidProfileName,
  loadCatalog,
  parseCatalog,
  profileDirFor,
  profilesDisabled,
  serializeCatalog,
} from '../src/profile-catalog.ts'
import type { BrowserProfile, CatalogDeps } from '../src/profile-catalog.ts'

const HOME = '/home/u/.dsh'
const LEGACY = `${HOME}/browser-profiles.json`
const THIRD = `${HOME}/${PROFILE_ROOT_DIR}/${CATALOG_FILE}`
const ENTRY = { name: 'a', description: 'd', userDataDir: '/x' }

interface Fake {
  deps: CatalogDeps
  reads: string[]
  created: Array<{ path: string; body: string }>
  dirs: string[]
}

function makeDeps(files: Record<string, string>, env: NodeJS.ProcessEnv = {}): Fake {
  const reads: string[] = []
  const created: Array<{ path: string; body: string }> = []
  const dirs: string[] = []
  const deps: CatalogDeps = {
    ...defaultCatalogDeps(env),
    env,
    dshHome: HOME,
    readFile: (path) => {
      reads.push(path)
      return files[path]
    },
    createExclusive: (path, body) => {
      created.push({ path, body })
      if (files[path] !== undefined) return false
      files[path] = body
      return true
    },
    mkdirp: (path) => {
      dirs.push(path)
    },
  }
  return { deps, reads, created, dirs }
}

function expectCatalogInvalid(run: () => unknown): void {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(ProfileError)
    expect((error as ProfileError).code).toBe('catalog-invalid')
    return
  }
  expect.unreachable('expected ProfileError catalog-invalid')
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('profile-catalog', () => {
  it('reads inline env JSON', () => {
    const fake = makeDeps({}, { DSH_BROWSER_PROFILES: JSON.stringify([ENTRY]) })
    const catalog = loadCatalog(fake.deps)
    expect(catalog.source).toEqual({ kind: 'inline' })
    expect(catalog.profiles[0]?.name).toBe('a')
    expect(fake.reads).toEqual([])
  })

  it('reads env path', () => {
    const fake = makeDeps({ '/c.json': JSON.stringify({ profiles: [ENTRY] }) }, { DSH_BROWSER_PROFILES: '/c.json' })
    const catalog = loadCatalog(fake.deps)
    expect(catalog.source).toEqual({ kind: 'file', path: '/c.json' })
    expect(catalog.profiles.map((p) => p.name)).toEqual(['a'])
  })

  it('falls back to legacy dsh-home file', () => {
    const fake = makeDeps({ [LEGACY]: JSON.stringify({ profiles: [ENTRY] }) })
    const catalog = loadCatalog(fake.deps)
    expect(catalog.source).toEqual({ kind: 'file', path: LEGACY })
    expect(fake.created).toEqual([])
  })

  it('falls back to browserprofile/browser-profiles.json', () => {
    const fake = makeDeps({ [THIRD]: JSON.stringify({ profiles: [ENTRY] }) })
    const catalog = loadCatalog(fake.deps)
    expect(catalog.source).toEqual({ kind: 'file', path: THIRD })
    expect(fake.reads).toEqual([LEGACY, THIRD])
    expect(fake.created).toEqual([])
  })

  it('creates browserprofile/browser-profiles.json with default using wx', () => {
    const fake = makeDeps({})
    const catalog = loadCatalog(fake.deps)
    expect(fake.created).toHaveLength(1)
    expect(fake.created[0]?.path).toBe(THIRD)
    const written = parseCatalog(fake.created[0]?.body ?? '', { kind: 'file', path: THIRD }, () => {})
    expect(written.profiles).toHaveLength(1)
    expect(written.profiles[0]?.name).toBe(DEFAULT_PROFILE_NAME)
    expect(written.profiles[0]?.userDataDir).toBe(`${HOME}/browserprofile/default`)
    expect(written.profiles[0]?.default).toBe(true)
    expect(catalog.source).toEqual({ kind: 'file', path: THIRD })
    expect(catalog.profiles[0]?.userDataDir).toBe(`${HOME}/browserprofile/default`)
  })

  it('accepts object form and useFor string or array', () => {
    const body = JSON.stringify({
      profiles: [
        { ...ENTRY, name: 'one', userDataDir: '/1', useFor: 'x' },
        { ...ENTRY, name: 'two', userDataDir: '/2', useFor: ['y', 'z'] },
      ],
    })
    const catalog = parseCatalog(body, { kind: 'inline' }, () => {})
    expect(catalog.profiles[0]?.useFor).toEqual(['x'])
    expect(catalog.profiles[1]?.useFor).toEqual(['y', 'z'])
  })

  it('rejects duplicate name', () => {
    const body = JSON.stringify([ENTRY, { ...ENTRY, userDataDir: '/y' }])
    expectCatalogInvalid(() => parseCatalog(body, { kind: 'inline' }, () => {}))
  })

  it('rejects duplicate userDataDir+profileDirectory', () => {
    const body = JSON.stringify([
      { ...ENTRY, name: 'p', userDataDir: '/x', profileDirectory: 'Default' },
      { ...ENTRY, name: 'q', userDataDir: '/x/', profileDirectory: 'Default' },
    ])
    expectCatalogInvalid(() => parseCatalog(body, { kind: 'inline' }, () => {}))
  })

  it('allows same userDataDir with different profileDirectory', () => {
    const body = JSON.stringify([
      { ...ENTRY, name: 'p', userDataDir: '/x', profileDirectory: 'Default' },
      { ...ENTRY, name: 'q', userDataDir: '/x', profileDirectory: 'Profile 1' },
    ])
    const catalog = parseCatalog(body, { kind: 'inline' }, () => {})
    expect(catalog.profiles.map((p) => p.name)).toEqual(['p', 'q'])
  })

  it('warns once on malformed entry', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const body = JSON.stringify([ENTRY, { name: 'broken', userDataDir: '/b' }])
    const fake = makeDeps({}, { DSH_BROWSER_PROFILES: body })
    const first = loadCatalog(fake.deps)
    const second = loadCatalog(fake.deps)
    expect(first.profiles.map((p) => p.name)).toEqual(['a'])
    expect(second.profiles.map((p) => p.name)).toEqual(['a'])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid names and traversal', () => {
    expect(isValidProfileName('../x')).toBe(false)
    expect(isValidProfileName('A')).toBe(false)
    expect(isValidProfileName('ok_1-2')).toBe(true)
    try {
      profileDirFor(HOME, '../x')
      expect.unreachable('profileDirFor must throw')
    } catch (error) {
      expect((error as ProfileError).code).toBe('invalid-name')
    }
    expect(profileDirFor(HOME, 'ok')).toBe(`${HOME}/${PROFILE_ROOT_DIR}/ok`)
  })

  it('reserves template name', () => {
    expect(isValidProfileName(TEMPLATE_DIR_NAME)).toBe(false)
    try {
      profileDirFor(HOME, TEMPLATE_DIR_NAME)
      expect.unreachable('profileDirFor must throw')
    } catch (error) {
      expect((error as ProfileError).code).toBe('invalid-name')
    }
    const warnings: string[] = []
    const body = JSON.stringify([ENTRY, { ...ENTRY, name: '_template', userDataDir: '/t' }])
    const catalog = parseCatalog(body, { kind: 'inline' }, (message) => warnings.push(message))
    expect(catalog.profiles.map((p) => p.name)).toEqual(['a'])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('_template')
  })

  it('creating catalog does not create or copy profile dirs', () => {
    const fake = makeDeps({})
    loadCatalog(fake.deps)
    expect(fake.dirs).toEqual([`${HOME}/browserprofile`])
    expect(fake.dirs).not.toContain(`${HOME}/browserprofile/default`)
  })

  it('rejects malformed JSON, wrong shape and missing env file', () => {
    expectCatalogInvalid(() => parseCatalog('{nope', { kind: 'inline' }, () => {}))
    expectCatalogInvalid(() => parseCatalog('{"profiles": 3}', { kind: 'inline' }, () => {}))
    expectCatalogInvalid(() => loadCatalog(makeDeps({}, { DSH_BROWSER_PROFILES: '/missing.json' }).deps))
    expectCatalogInvalid(() => parseCatalog(JSON.stringify([{ ...ENTRY, name: 'Bad Name' }]), { kind: 'inline' }, () => {}))
  })

  it('reuses the existing file when wx loses the creation race', () => {
    const files: Record<string, string> = {}
    const fake = makeDeps(files)
    const original = fake.deps.createExclusive
    fake.deps.createExclusive = (path, body) => {
      files[path] = JSON.stringify({ profiles: [ENTRY] })
      return original(path, body)
    }
    const catalog = loadCatalog(fake.deps)
    expect(catalog.profiles.map((p) => p.name)).toEqual(['a'])
    expect(catalog.source).toEqual({ kind: 'file', path: THIRD })
  })

  it('treats off and empty env as no env source', () => {
    for (const value of ['off', '  ']) {
      const fake = makeDeps({ [LEGACY]: JSON.stringify([ENTRY]) }, { DSH_BROWSER_PROFILES: value })
      expect(loadCatalog(fake.deps).source).toEqual({ kind: 'file', path: LEGACY })
    }
  })

  it('drops a lone _template entry with a warning and yields an empty catalog', () => {
    const warnings: string[] = []
    const body = JSON.stringify([{ ...ENTRY, name: TEMPLATE_DIR_NAME }])
    const catalog = parseCatalog(body, { kind: 'inline' }, (message) => warnings.push(message))
    expect(catalog.profiles).toEqual([])
    expect(warnings).toHaveLength(1)
  })

  it('default deps: readFile maps ENOENT to undefined and createExclusive never overwrites', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-catalog-'))
    try {
      const deps = defaultCatalogDeps({})
      const file = join(dir, 'c.json')
      expect(deps.readFile(file)).toBeUndefined()
      expect(deps.createExclusive(file, 'first')).toBe(true)
      expect(deps.createExclusive(file, 'second')).toBe(false)
      expect(readFileSync(file, 'utf8')).toBe('first')
      expect(deps.readFile(file)).toBe('first')
      writeFileSync(join(dir, 'd'), '')
      expectCatalogInvalid(() => deps.readFile(dir))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('off switch', () => {
    expect(profilesDisabled({ DSH_BROWSER_PROFILES: 'off' })).toBe(true)
    expect(profilesDisabled({})).toBe(false)
  })

  it('serializeCatalog round-trips', () => {
    const list: BrowserProfile[] = [
      { name: 'a', description: 'd', userDataDir: '/x', useFor: ['u'], default: true, port: 61000 },
      { name: 'b', description: 'e', userDataDir: '/y', profileDirectory: 'Profile 1' },
    ]
    const text = serializeCatalog(list)
    expect(text.endsWith('}\n')).toBe(true)
    expect(parseCatalog(text, { kind: 'inline' }, () => {}).profiles).toEqual(list)
  })
})
