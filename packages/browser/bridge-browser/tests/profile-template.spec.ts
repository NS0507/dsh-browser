import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ProfileError } from '../src/profile-catalog.ts'
import {
  REPO_TEMPLATE_DIR,
  SESSION_DATA_PATTERN,
  TEMPLATE_FILES,
  TEMPLATE_META_FILE,
  buildTemplate,
  defaultTemplateFs,
  ensureTemplate,
  listTemplateFiles,
  materializeProfile,
  templateDirFor,
  templateNeedsRebuild,
} from '../src/profile-template.ts'
import type { TemplateFs } from '../src/profile-template.ts'

const HOME = '/h'
const TDIR = '/h/browserprofile/_template'
const PREFS_SOURCE = JSON.stringify({
  extensions: { ui: { developer_mode: true } },
  browser: { has_seen_welcome_page: true },
  distribution: { skip_first_run_ui: true },
})
const SOURCES: Record<string, string> = {
  [`${REPO_TEMPLATE_DIR}/Default/Preferences`]: PREFS_SOURCE,
  [`${REPO_TEMPLATE_DIR}/First Run`]: '',
}
const EXPECTED = ['.template-meta.json', 'Default/Preferences', 'First Run']

interface Fake {
  fs: TemplateFs
  files: Map<string, string>
  dirs: Set<string>
  reads: string[]
  lists: string[]
  copies: Array<[string, string]>
  writes: string[]
}

type FakeStore = Pick<Fake, 'files' | 'dirs'>

function createFakeStore(seed: Record<string, string>): FakeStore & { put: (p: string, body: string) => void; addDirs: (p: string) => void } {
  const files = new Map<string, string>()
  const dirs = new Set<string>(['/'])
  const addDirs = (p: string): void => {
    for (let d = dirname(p); d !== '/' && !dirs.has(d); d = dirname(d)) dirs.add(d)
  }
  const put = (p: string, body: string): void => {
    addDirs(p)
    files.set(p, body)
  }
  for (const [p, body] of Object.entries(seed)) put(p, body)
  return { files, dirs, put, addDirs }
}

function listChildren(store: FakeStore, p: string): string[] {
  const out = new Set<string>()
  for (const k of [...store.files.keys(), ...store.dirs]) {
    if (k !== p && dirname(k) === p) out.add(k.slice(p.length + 1))
  }
  return [...out]
}

function removeSubtree(store: FakeStore, p: string): void {
  for (const k of [...store.files.keys()]) if (k === p || k.startsWith(`${p}/`)) store.files.delete(k)
  for (const d of [...store.dirs]) if (d === p || d.startsWith(`${p}/`)) store.dirs.delete(d)
}

function makeFake(seed: Record<string, string> = {}): Fake {
  const store = createFakeStore({ ...SOURCES, ...seed })
  const { files, dirs, put } = store
  const reads: string[] = []
  const lists: string[] = []
  const copies: Array<[string, string]> = []
  const writes: string[] = []
  const fs: TemplateFs = {
    readFile: (p) => {
      reads.push(p)
      return files.get(p)
    },
    writeFile: (p, body) => {
      writes.push(p)
      put(p, body)
    },
    mkdirp: (p) => {
      dirs.add(p)
      store.addDirs(p)
    },
    removeTree: (p) => removeSubtree(store, p),
    exists: (p) => files.has(p) || dirs.has(p),
    listDir: (p) => {
      lists.push(p)
      return listChildren(store, p)
    },
    isDirectory: (p) => dirs.has(p),
    copyFile: (from, to) => {
      copies.push([from, to])
      const body = files.get(from)
      if (body === undefined) throw new Error(`missing ${from}`)
      put(to, body)
    },
  }
  return { fs, files, dirs, reads, lists, copies, writes }
}

const manifest = (version: string): Record<string, string> => ({
  '/ext/manifest.json': JSON.stringify({ name: 'x', version }),
})

interface Prefs {
  extensions: { ui: { developer_mode: boolean } }
  browser: { has_seen_welcome_page: boolean }
  distribution: { skip_first_run_ui: boolean }
}

function prefs(f: Fake, dir = TDIR): Prefs {
  return JSON.parse(f.files.get(`${dir}/Default/Preferences`) ?? '{}') as Prefs
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (e) {
    return e instanceof ProfileError ? e.code : `other:${String(e)}`
  }
  return undefined
}

describe('profile-template', () => {
  it('template dir is under browserprofile', () => {
    expect(templateDirFor('/h')).toBe('/h/browserprofile/_template')
  })

  it('writes developer mode and first-run prefs', () => {
    const f = makeFake(manifest('0.1.7'))
    buildTemplate(TDIR, '/ext', f.fs)
    const p = prefs(f)
    expect(p.extensions.ui.developer_mode).toBe(true)
    expect(p.browser.has_seen_welcome_page).toBe(true)
    expect(p.distribution.skip_first_run_ui).toBe(true)
    expect(f.files.has(`${TDIR}/First Run`)).toBe(true)
  })

  it('template is usable: Preferences has developer_mode and first-run prefs, extension path absolute', () => {
    const f = makeFake(manifest('0.1.7'))
    buildTemplate(TDIR, '/ext', f.fs)
    const p = prefs(f)
    expect(p.extensions.ui.developer_mode).toBe(true)
    expect(p.browser.has_seen_welcome_page).toBe(true)
    expect(p.distribution.skip_first_run_ui).toBe(true)
    const meta = JSON.parse(f.files.get(`${TDIR}/${TEMPLATE_META_FILE}`) ?? '{}')
    expect(isAbsolute(meta.extensionDir)).toBe(true)
    expect(meta.extensionDir).toBe('/ext')
    expect(meta.extensionVersion).toBe('0.1.7')
    expect(templateNeedsRebuild(TDIR, '/ext', f.fs)).toBe(false)
  })

  it('template contains no cookies/history files after build', () => {
    const f = makeFake(manifest('0.1.7'))
    buildTemplate(TDIR, '/ext', f.fs)
    const listed = listTemplateFiles(TDIR, f.fs)
    expect(listed).toEqual(EXPECTED)
    expect(TEMPLATE_FILES).toEqual(['Default/Preferences', 'First Run'])
    for (const name of listed) expect(SESSION_DATA_PATTERN.test(name)).toBe(false)
    for (const bad of ['Cookies', 'History', 'Login Data', 'Web Data', 'Current Session', 'Local Storage']) {
      expect(listed.some((n) => n.includes(bad))).toBe(false)
    }
  })

  it('requires absolute extension dir', () => {
    const f = makeFake(manifest('0.1.7'))
    expect(codeOf(() => buildTemplate(TDIR, 'rel/ext', f.fs))).toBe('template-invalid')
    expect(f.writes).toEqual([])
  })

  it('requires extension manifest', () => {
    const f = makeFake()
    expect(codeOf(() => buildTemplate(TDIR, '/ext', f.fs))).toBe('template-invalid')
    expect(f.writes).toEqual([])
    expect(f.dirs.has(TDIR)).toBe(false)
  })

  it('rebuilds when manifest version differs', () => {
    const f = makeFake(manifest('0.1.6'))
    buildTemplate(TDIR, '/ext', f.fs)
    f.files.set('/ext/manifest.json', JSON.stringify({ version: '0.1.7' }))
    expect(templateNeedsRebuild(TDIR, '/ext', f.fs)).toBe(true)
    f.files.set('/ext/manifest.json', JSON.stringify({ version: '0.1.6' }))
    expect(templateNeedsRebuild(TDIR, '/ext', f.fs)).toBe(false)
  })

  it('rebuilds when extensionDir changes', () => {
    const f = makeFake({ ...manifest('0.1.7'), '/ext2/manifest.json': JSON.stringify({ version: '0.1.7' }) })
    buildTemplate(TDIR, '/ext', f.fs)
    expect(templateNeedsRebuild(TDIR, '/ext2', f.fs)).toBe(true)
  })

  it('rebuilds when template is polluted', () => {
    const f = makeFake(manifest('0.1.7'))
    buildTemplate(TDIR, '/ext', f.fs)
    f.files.set(`${TDIR}/Default/Cookies`, 'secret')
    expect(templateNeedsRebuild(TDIR, '/ext', f.fs)).toBe(true)
    ensureTemplate(TDIR, '/ext', f.fs)
    expect(listTemplateFiles(TDIR, f.fs)).toEqual(EXPECTED)
    expect(templateNeedsRebuild(TDIR, '/ext', f.fs)).toBe(false)
  })

  it('rebuilds when template is missing', () => {
    const f = makeFake(manifest('0.1.7'))
    expect(templateNeedsRebuild(TDIR, '/ext', f.fs)).toBe(true)
    ensureTemplate(TDIR, '/ext', f.fs)
    expect(listTemplateFiles(TDIR, f.fs)).toEqual(EXPECTED)
  })

  it('materialize copies only template files', () => {
    const f = makeFake(manifest('0.1.7'))
    buildTemplate(TDIR, '/ext', f.fs)
    for (const junk of ['SingletonLock', 'Default/Cache/x', 'GPUCache/z']) f.files.set(`${TDIR}/${junk}`, 'j')
    materializeProfile(HOME, '/h/browserprofile/w', '/ext', f.fs)
    expect(listTemplateFiles('/h/browserprofile/w', f.fs)).toEqual(['Default/Preferences', 'First Run'])
    expect(f.files.has(`/h/browserprofile/w/${TEMPLATE_META_FILE}`)).toBe(false)
    expect(listTemplateFiles(TDIR, f.fs)).toEqual(EXPECTED)
    expect(f.files.get('/h/browserprofile/w/Default/Preferences')).toBe(f.files.get(`${TDIR}/Default/Preferences`))
  })

  it('create_profile copies from template dir only', () => {
    const f = makeFake(manifest('0.1.7'))
    materializeProfile(HOME, '/h/browserprofile/w', '/ext', f.fs)
    const profileCopies = f.copies.filter(([, to]) => to.startsWith('/h/browserprofile/w/'))
    expect(profileCopies.length).toBe(2)
    for (const [from, to] of profileCopies) {
      expect(from.startsWith(`${TDIR}/`)).toBe(true)
      expect(to.startsWith('/h/browserprofile/w/')).toBe(true)
      expect(TEMPLATE_FILES).toContain(from.slice(TDIR.length + 1))
    }
    const touched = [...f.reads, ...f.lists]
    for (const p of touched) expect(p === TDIR || p.startsWith(`${TDIR}/`) || p === '/ext/manifest.json' || p.startsWith(`${REPO_TEMPLATE_DIR}/`)).toBe(true)
  })

  it('never copies from another profile', () => {
    const f = makeFake({
      ...manifest('0.1.7'),
      '/h/browserprofile/default/Default/Cookies': 'c1',
      '/home/u/.config/chromium/Default/Cookies': 'c2',
    })
    materializeProfile(HOME, '/h/browserprofile/w', '/ext', f.fs)
    const all = [...f.reads, ...f.lists, ...f.copies.flat()]
    expect(all.some((p) => p.startsWith('/h/browserprofile/default'))).toBe(false)
    expect(all.some((p) => p.startsWith('/home/u/.config/chromium'))).toBe(false)
    expect(f.files.has('/h/browserprofile/w/Default/Cookies')).toBe(false)
    expect(listTemplateFiles('/h/browserprofile/w', f.fs)).toEqual(['Default/Preferences', 'First Run'])
  })

  it('writes the meta file last so an interrupted build is rebuilt', () => {
    const f = makeFake(manifest('0.1.7'))
    buildTemplate(TDIR, '/ext', f.fs)
    expect(f.writes[f.writes.length - 1]).toBe(`${TDIR}/${TEMPLATE_META_FILE}`)
  })

  it('removes the partial profile dir when a copy fails', () => {
    const f = makeFake(manifest('0.1.7'))
    const inner = f.fs.copyFile
    let calls = 0
    f.fs.copyFile = (from, to) => {
      calls += 1
      if (calls === TEMPLATE_FILES.length + 2) throw new Error('disk full')
      inner(from, to)
    }
    expect(codeOf(() => materializeProfile(HOME, '/h/browserprofile/w', '/ext', f.fs))).toBe('other:Error: disk full')
    expect(f.fs.exists('/h/browserprofile/w')).toBe(false)
    expect(f.fs.exists(`${TDIR}/Default/Preferences`)).toBe(true)
  })

  it('refuses to overwrite existing dir', () => {
    const f = makeFake({ ...manifest('0.1.7'), '/h/browserprofile/w/keep': 'x' })
    expect(codeOf(() => materializeProfile(HOME, '/h/browserprofile/w', '/ext', f.fs))).toBe('exists')
    expect(f.copies.filter(([, to]) => to.startsWith('/h/browserprofile/w/'))).toEqual([])
    expect(f.files.get('/h/browserprofile/w/keep')).toBe('x')
  })

  it('refuses to materialize into template', () => {
    for (const target of [TDIR, `${TDIR}/x`]) {
      const f = makeFake(manifest('0.1.7'))
      expect(codeOf(() => materializeProfile(HOME, target, '/ext', f.fs))).toBe('template-invalid')
      expect(f.copies.filter(([from]) => from.startsWith(`${TDIR}/`))).toEqual([])
    }
  })

  it('template is copied byte-for-byte from repo source files', () => {
    const f = makeFake(manifest('0.1.7'))
    buildTemplate(TDIR, '/ext', f.fs)
    for (const file of TEMPLATE_FILES) {
      expect(f.files.get(`${TDIR}/${file}`)).toBe(f.files.get(`${REPO_TEMPLATE_DIR}/${file}`))
    }
    expect(f.copies.map(([from]) => from).sort()).toEqual(TEMPLATE_FILES.map((n) => `${REPO_TEMPLATE_DIR}/${n}`).sort())
    const meta = JSON.parse(f.files.get(`${TDIR}/${TEMPLATE_META_FILE}`) ?? '{}')
    expect(meta.sourceHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('editing a repo template file triggers rebuild via sourceHash', () => {
    const f = makeFake(manifest('0.1.7'))
    ensureTemplate(TDIR, '/ext', f.fs)
    expect(templateNeedsRebuild(TDIR, '/ext', f.fs)).toBe(false)
    f.files.set(`${REPO_TEMPLATE_DIR}/Default/Preferences`, '{"edited":true}')
    expect(templateNeedsRebuild(TDIR, '/ext', f.fs)).toBe(true)
    ensureTemplate(TDIR, '/ext', f.fs)
    expect(f.files.get(`${TDIR}/Default/Preferences`)).toBe('{"edited":true}')
    expect(templateNeedsRebuild(TDIR, '/ext', f.fs)).toBe(false)
  })

  it('missing repo template file fails with template-invalid and leaves no _template', () => {
    const f = makeFake(manifest('0.1.7'))
    buildTemplate(TDIR, '/ext', f.fs)
    f.files.delete(`${REPO_TEMPLATE_DIR}/First Run`)
    expect(codeOf(() => buildTemplate(TDIR, '/ext', f.fs))).toBe('template-invalid')
    expect(f.fs.exists(TDIR)).toBe(false)
    const g = makeFake(manifest('0.1.7'))
    expect(codeOf(() => buildTemplate(TDIR, '/ext', g.fs, '/nowhere'))).toBe('template-invalid')
    expect(g.fs.exists(TDIR)).toBe(false)
  })

  it('a failing copy during build leaves no partial _template', () => {
    const f = makeFake(manifest('0.1.7'))
    const inner = f.fs.copyFile
    f.fs.copyFile = (from, to) => {
      if (to.endsWith('First Run')) throw new Error('disk full')
      inner(from, to)
    }
    expect(codeOf(() => buildTemplate(TDIR, '/ext', f.fs))).toBe('template-invalid')
    expect(f.fs.exists(TDIR)).toBe(false)
  })

  it('default repo template dir resolves to packages/browser/bridge-browser/profile-template and contains exactly TEMPLATE_FILES', () => {
    expect(REPO_TEMPLATE_DIR).toBe(fileURLToPath(new URL('../profile-template', import.meta.url)))
    expect(REPO_TEMPLATE_DIR.endsWith('packages/browser/bridge-browser/profile-template')).toBe(true)
    const fs = defaultTemplateFs()
    expect(listTemplateFiles(REPO_TEMPLATE_DIR, fs)).toEqual([...TEMPLATE_FILES].sort())
    expect(readFileSync(join(REPO_TEMPLATE_DIR, 'First Run'), 'utf8')).toBe('')
    expect(JSON.parse(readFileSync(join(REPO_TEMPLATE_DIR, 'Default/Preferences'), 'utf8'))).toEqual(JSON.parse(PREFS_SOURCE))
  })

  it('real fs: materialize from an injected temp source dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'tpl-src-'))
    try {
      mkdirSync(join(root, 'src/Default'), { recursive: true })
      mkdirSync(join(root, 'ext'))
      writeFileSync(join(root, 'src/Default/Preferences'), '{"k":1}\n')
      writeFileSync(join(root, 'src/First Run'), '')
      writeFileSync(join(root, 'ext/manifest.json'), JSON.stringify({ version: '1.0.0' }))
      const dest = join(root, 'home/browserprofile/p')
      materializeProfile(join(root, 'home'), dest, join(root, 'ext'), defaultTemplateFs(), join(root, 'src'))
      expect(readFileSync(join(dest, 'Default/Preferences'), 'utf8')).toBe('{"k":1}\n')
      expect(readdirSync(dest).sort()).toEqual(['Default', 'First Run'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('defaultTemplateFs round-trips on a real temp dir', async () => {
    const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const base = join(process.cwd(), '..', '..', '..', '.artifacts', 'dsh-test')
    mkdirSync(base, { recursive: true })
    const root = mkdtempSync(join(base, 't04-'))
    try {
      mkdirSync(join(root, 'ext'))
      writeFileSync(join(root, 'ext', 'manifest.json'), JSON.stringify({ version: '1.0.0' }))
      const fs = defaultTemplateFs()
      const dest = join(root, 'home', 'browserprofile', 'p')
      materializeProfile(join(root, 'home'), dest, join(root, 'ext'), fs)
      expect(listTemplateFiles(dest, fs)).toEqual(['Default/Preferences', 'First Run'])
      expect(fs.readFile(join(dest, 'nope'))).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('defaultTemplateFs does not follow symlinks (loop, dangling target)', async () => {
    const { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, existsSync } = await import('node:fs')
    const { join } = await import('node:path')
    const base = join(process.cwd(), '..', '..', '..', '.artifacts', 'dsh-test')
    mkdirSync(base, { recursive: true })
    const root = mkdtempSync(join(base, 't04-'))
    try {
      mkdirSync(join(root, 'ext'))
      writeFileSync(join(root, 'ext', 'manifest.json'), JSON.stringify({ version: '1.0.0' }))
      mkdirSync(join(root, 'outside'))
      writeFileSync(join(root, 'outside', 'keep'), 'k')
      const home = join(root, 'home')
      const tdir = templateDirFor(home)
      const fs = defaultTemplateFs()
      ensureTemplate(tdir, join(root, 'ext'), fs)
      symlinkSync(tdir, join(tdir, 'loop'))
      symlinkSync(join(root, 'outside'), join(tdir, 'Default', 'out'))
      expect(templateNeedsRebuild(tdir, join(root, 'ext'), fs)).toBe(true)
      ensureTemplate(tdir, join(root, 'ext'), fs)
      expect(listTemplateFiles(tdir, fs)).toEqual(EXPECTED)
      expect(existsSync(join(root, 'outside', 'keep'))).toBe(true)
      const dangling = join(root, 'dangling')
      symlinkSync(join(root, 'nowhere'), dangling)
      expect(fs.exists(dangling)).toBe(true)
      expect(codeOf(() => materializeProfile(home, dangling, join(root, 'ext'), fs))).toBe('exists')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
