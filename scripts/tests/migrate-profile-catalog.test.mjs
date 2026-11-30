import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { after } from 'node:test'
import { planMigration, runMigration } from '../migrate-profile-catalog.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const script = join(root, 'scripts', 'migrate-profile-catalog.mjs')
const base = join(root, '.artifacts', 'migrate-test')
mkdirSync(base, { recursive: true })
const scratch = mkdtempSync(join(base, 'run-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

const HOME = '/home/u'
const DSH_HOME = '/tmp/h'
const RANGE = { min: 61000, max: 64999 }
const CATALOG_PATH = `${DSH_HOME}/browser-profiles.json`
const PID = 4242

const legacyCatalog = (extra = {}) => ({
  profiles: [
    {
      name: 'default', description: 'daily', port: 3101, userDataDir: `${HOME}/.config/chromium`,
      profileDirectory: 'Default', useFor: ['a', 'b'], default: true, ...extra,
    },
    { name: 'user-1', description: 'u', port: 3102, userDataDir: `${HOME}/.dsh/browser-profiles/user-1`, profileDirectory: 'Default' },
  ],
})

const plan = (catalog, options = {}) =>
  planMigration(JSON.stringify(catalog), { dshHome: DSH_HOME, home: HOME, ports: RANGE, ...options })

/** In-memory fs that records every call as `[method, ...paths]`. */
function recordingFs(files) {
  const calls = []
  const store = new Map(Object.entries(files))
  return {
    calls,
    store,
    readFile(path) { calls.push(['readFile', path]); if (!store.has(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return store.get(path) },
    writeFile(path, body) { calls.push(['writeFile', path]); store.set(path, body) },
    rename(from, to) { calls.push(['rename', from, to]); store.set(to, store.get(from)); store.delete(from) },
    copyFile(from, to) { calls.push(['copyFile', from, to]); store.set(to, store.get(from)) },
    mkdir(path) { calls.push(['mkdir', path]) },
    readdir(path) { calls.push(['readdir', path]); return [] },
    stat(path) { calls.push(['stat', path]); return {} },
  }
}

const runEnv = { HOME, DSH_HOME }
const run = (argv, fs, log = () => {}) => runMigration(argv, fs, { env: runEnv, pid: PID, log })

test('dry-run writes nothing', () => {
  const original = JSON.stringify(legacyCatalog())
  const fs = recordingFs({ [CATALOG_PATH]: original })
  const lines = []
  const code = run([], fs, (line) => lines.push(line))
  assert.equal(code, 0)
  assert.deepEqual(fs.calls.filter(([method]) => method !== 'readFile'), [])
  assert.equal(fs.store.get(CATALOG_PATH), original)
  const output = lines.join('\n')
  assert.match(output, /dry-run/)
  assert.ok(output.includes(`${HOME}/.config/chromium`))
  assert.ok(output.includes(`${DSH_HOME}/browserprofile/default`))
})

test('ports outside DSH_BROWSER_PROFILE_PORTS dropped (3101-3104)', () => {
  const catalog = legacyCatalog()
  catalog.profiles.push({ name: 'ok', description: 'k', userDataDir: '/x', port: 61500 })
  const { nextText, changes } = plan(catalog)
  const profiles = JSON.parse(nextText).profiles
  assert.equal('port' in profiles[0], false)
  assert.equal('port' in profiles[1], false)
  assert.equal(profiles[2].port, 61500)
  assert.equal(changes.filter((change) => change.includes('port')).length, 2)
  const custom = plan(catalog, { ports: { min: 3100, max: 3200 } })
  assert.equal(JSON.parse(custom.nextText).profiles[0].port, 3101)
})

test('apply writes .bak then tmp+rename', () => {
  const original = JSON.stringify(legacyCatalog())
  const fs = recordingFs({ [CATALOG_PATH]: original })
  const code = run(['--apply'], fs)
  assert.equal(code, 0)
  const writes = fs.calls.filter(([method]) => method !== 'readFile')
  assert.deepEqual(writes, [
    ['copyFile', CATALOG_PATH, `${CATALOG_PATH}.bak`],
    ['writeFile', `${CATALOG_PATH}.${PID}.tmp`],
    ['rename', `${CATALOG_PATH}.${PID}.tmp`, CATALOG_PATH],
  ])
  assert.equal(fs.store.get(`${CATALOG_PATH}.bak`), original)
  assert.notEqual(fs.store.get(CATALOG_PATH), original)
})

test('unknown fields preserved', () => {
  const catalog = legacyCatalog({ futureField: { nested: [1, 2] } })
  catalog.topLevelNote = 'keep'
  const parsed = JSON.parse(plan(catalog).nextText)
  assert.deepEqual(parsed.profiles[0].futureField, { nested: [1, 2] })
  assert.equal(parsed.topLevelNote, 'keep')
  assert.equal(parsed.profiles[1].description, 'u')
  assert.equal(parsed.profiles[1].userDataDir, `${HOME}/.dsh/browser-profiles/user-1`)
})

test('useFor array preserved', () => {
  const profiles = JSON.parse(plan(legacyCatalog()).nextText).profiles
  assert.deepEqual(profiles[0].useFor, ['a', 'b'])
  const asString = JSON.parse(plan(legacyCatalog({ useFor: 'solo' })).nextText).profiles[0]
  assert.equal(asString.useFor, 'solo')
})

test('default moved to dsh browserprofile dir', () => {
  const original = JSON.stringify(legacyCatalog())
  const fs = recordingFs({ [CATALOG_PATH]: original })
  assert.equal(run(['--apply'], fs), 0)
  const moved = JSON.parse(fs.store.get(CATALOG_PATH)).profiles[0]
  assert.equal(moved.userDataDir, '/tmp/h/browserprofile/default')
  assert.equal('profileDirectory' in moved, false)
  assert.equal(moved.default, true)
  const dry = recordingFs({ [CATALOG_PATH]: original })
  assert.equal(run([], dry), 0)
  assert.equal(dry.store.get(CATALOG_PATH), original)
})

test('chromium entry under another name is matched by string path only', () => {
  const catalog = { profiles: [{ name: 'daily', description: 'd', userDataDir: `${HOME}/.config/chromium/`, profileDirectory: 'Profile 1' }] }
  const entry = JSON.parse(plan(catalog).nextText).profiles[0]
  assert.equal(entry.userDataDir, '/tmp/h/browserprofile/default')
  assert.equal('profileDirectory' in entry, false)
  const unchanged = plan({ profiles: [{ name: 'other', description: 'd', userDataDir: '/elsewhere' }] })
  assert.deepEqual(unchanged.changes, [])
})

test('migrate never reads ~/.config/chromium', () => {
  const fs = recordingFs({ [CATALOG_PATH]: JSON.stringify(legacyCatalog()) })
  assert.equal(run(['--apply'], fs), 0)
  const allowed = new Set([CATALOG_PATH, `${CATALOG_PATH}.bak`, `${CATALOG_PATH}.${PID}.tmp`])
  const paths = fs.calls.flatMap(([, ...args]) => args)
  assert.ok(paths.length > 0)
  for (const path of paths) assert.ok(allowed.has(path), `unexpected path ${path}`)
  assert.equal(paths.some((path) => path.startsWith(`${HOME}/.config/chromium`)), false)

  const home = join(scratch, 'real-home')
  const chromium = join(home, '.config', 'chromium')
  const dsh = join(scratch, 'real-dsh')
  mkdirSync(chromium, { recursive: true })
  mkdirSync(dsh, { recursive: true })
  const realCatalog = { profiles: [{ name: 'default', description: 'd', userDataDir: chromium, port: 3101 }] }
  writeFileSync(join(dsh, 'browser-profiles.json'), JSON.stringify(realCatalog))
  chmodSync(chromium, 0)
  try {
    const result = spawnSync(process.execPath, [script, '--apply'], { env: { ...process.env, HOME: home, DSH_HOME: dsh }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stdout + result.stderr)
  } finally {
    chmodSync(chromium, 0o700)
  }
  const migrated = JSON.parse(readFileSync(join(dsh, 'browser-profiles.json'), 'utf8')).profiles[0]
  assert.equal(migrated.userDataDir, join(dsh, 'browserprofile', 'default'))
})

test('migrate does not create profile dir or copy data', () => {
  const fs = recordingFs({ [CATALOG_PATH]: JSON.stringify(legacyCatalog()) })
  assert.equal(run(['--apply'], fs), 0)
  assert.equal(fs.calls.filter(([method]) => method === 'mkdir').length, 0)
  const copies = fs.calls.filter(([method]) => method === 'copyFile')
  assert.deepEqual(copies, [['copyFile', CATALOG_PATH, `${CATALOG_PATH}.bak`]])

  const home = join(scratch, 'nocreate-home')
  const dsh = join(scratch, 'nocreate-dsh')
  mkdirSync(home, { recursive: true })
  mkdirSync(dsh, { recursive: true })
  writeFileSync(join(dsh, 'browser-profiles.json'), JSON.stringify({ profiles: [{ name: 'default', description: 'd', userDataDir: join(home, '.config', 'chromium') }] }))
  const result = spawnSync(process.execPath, [script, '--apply'], { env: { ...process.env, HOME: home, DSH_HOME: dsh }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(existsSync(join(dsh, 'browserprofile', 'default')), false)
})

test('migrate leaves template untouched', () => {
  const home = join(scratch, 'tpl-home')
  const dsh = join(scratch, 'tpl-dsh')
  const template = join(dsh, 'browserprofile', '_template')
  mkdirSync(join(template, 'Default'), { recursive: true })
  mkdirSync(home, { recursive: true })
  const files = ['.template-meta.json', join('Default', 'Preferences'), 'First Run']
  const past = new Date('2020-01-02T03:04:05Z')
  for (const file of files) {
    writeFileSync(join(template, file), '{}')
    utimesSync(join(template, file), past, past)
  }
  writeFileSync(join(dsh, 'browser-profiles.json'), JSON.stringify({ profiles: [{ name: 'default', description: 'd', userDataDir: join(home, '.config', 'chromium') }] }))
  const result = spawnSync(process.execPath, [script, '--apply'], { env: { ...process.env, HOME: home, DSH_HOME: dsh }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const listing = spawnSync('find', ['.', '-type', 'f'], { cwd: template, encoding: 'utf8' }).stdout.split('\n').filter(Boolean).sort()
  assert.deepEqual(listing, ['./.template-meta.json', './Default/Preferences', './First Run'])
  for (const file of files) assert.equal(statSync(join(template, file)).mtimeMs, past.getTime())
})

test('missing or invalid catalog exits non-zero without writing', () => {
  const missing = recordingFs({})
  const lines = []
  assert.equal(run(['--apply'], missing, (line) => lines.push(line)), 1)
  assert.deepEqual(missing.calls.filter(([method]) => method !== 'readFile'), [])
  const broken = recordingFs({ [CATALOG_PATH]: '{not json' })
  assert.equal(run(['--apply'], broken), 1)
  assert.equal(broken.store.get(CATALOG_PATH), '{not json')
  assert.equal(run(['--bogus'], recordingFs({})), 2)
})
