/**
 * Real-Chromium smoke test for browser profiles (PLAN.md T15, steps 1-9).
 *
 * Why a script and not a unit test: the fence, the resolve route, the
 * listener per profile and the template all only prove themselves with a real
 * dsh-harness and a real Chromium. Everything runs under a throwaway
 * DSH_HOME in `$HOME/.artifacts-dsh-smoke`, which is deleted at the end.
 * The harness is stopped by PID taken from `ss`, never by pattern.
 *
 * Usage: `node scripts/smoke-profiles.mjs [--runtime source|npm] [--harness <bin.js>] [--keep]`.
 * `source` (default) runs steps 1-9 on the dsh-harness build from source,
 * `npm` runs only steps 6-7 on `node_modules/.bin/dsh` (no fence).
 *
 * @module
 */

import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { extensionIdFromPath } from '../packages/browser/bridge-browser/src/launch-tool.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const pluginDir = join(root, 'packages/browser/bridge-browser')
const extensionDist = join(root, 'extensions/dsh-browser/dist')
const home = homedir()
const SMOKE_PORT = 3080
const LOOPBACK = `http://127.0.0.1:${SMOKE_PORT}`
const EVIL_ORIGIN = 'https://evil.test'
const TRUSTED_HOST = 'iamdead.men'
const PROFILE_PORT_MIN = 61000
const PROFILE_PORT_MAX = 64999
const STARTUP_TIMEOUT_MS = 90_000
const POLL_MS = 200
const STOP_TIMEOUT_MS = 20_000
const TOOL_TIMEOUT_MS = 120_000
const XVFB_DISPLAY = 77
const XVFB_SCREEN = '1280x800x24'
const TEMPLATE_FILES = ['./.template-meta.json', './Default/Preferences', './First Run']

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const runtime = option('--runtime', 'source')
const harnessBin = option('--harness', join(home, '.artifacts-dsh-spike/harness/apps/cli/lib/bin.js'))
const npmBin = join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const cli = runtime === 'npm' ? npmBin : harnessBin

/** The source harness fence answers 403 before the route (or its absence) is reached; the npm run must give the plan's exact codes. */
const fenceNote = runtime === 'source' ? ' (fence 403 also accepted on source)' : ''
const ROUTE_ABSENT_STATUSES = runtime === 'source' ? ['403', '404', '405'] : ['404', '405']
const results = []
const record = (label, ok, detail = '') => {
  results.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail === '' ? '' : ` :: ${detail}`}`)
}
const expectEqual = (label, actual, expected) =>
  record(label, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`)

function listProcesses() {
  const out = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' }).stdout.split('\n')
  return out.map((line) => line.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean).map((m) => ({ pid: Number(m[1]), args: m[2] }))
}

/** Processes started with exactly this user-data-dir (main browser only unless `children`). */
function browsersFor(dir, children = false) {
  const flagText = `--user-data-dir=${dir}`
  return listProcesses().filter((proc) => {
    const parts = proc.args.split(' ')
    return parts.includes(flagText) && (children || !proc.args.includes(' --type='))
  })
}

function portListenerPid(port) {
  const out = spawnSync('ss', ['-ltnp', `sport = :${port}`], { encoding: 'utf8' }).stdout
  const match = out.match(/pid=(\d+)/)
  return match === null ? undefined : Number(match[1])
}

function templateProcessCount(dir) {
  const out = spawnSync('pgrep', ['-fc', '--', `--user-data-dir=${dir}`], { encoding: 'utf8' }).stdout.trim()
  return out === '' ? 0 : Number(out)
}

function runCli(env, cliArgs) {
  const result = spawnSync(process.execPath, [cli, ...cliArgs], { cwd: root, env, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`dsh ${cliArgs.join(' ')} failed: ${result.stdout}${result.stderr}`)
}

function curl(curlArgs) {
  return spawnSync('curl', ['-s', '--max-time', '20', ...curlArgs], { encoding: 'utf8' }).stdout
}

const status = (curlArgs) => curl(['-o', '/dev/null', '-w', '%{http_code}', ...curlArgs])
/** Headers plus status of one request: the fence rule is "never 2xx and never an `access-control-allow-*` header". */
const rawResponse = (curlArgs) => curl(['-D', '-', '-o', '/dev/null', '-w', '\nCODE:%{http_code}', ...curlArgs])
const codeOf = (raw) => raw.match(/CODE:(\d+)\s*$/)?.[1]
const hasAllowHeader = (raw) => /^access-control-allow-/im.test(raw)

async function waitFor(check, label, timeoutMs = STARTUP_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(POLL_MS)
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Chromium wrapper: headless mode cannot hand a second invocation to the running instance, so Xvfb is used instead. */
function writeBrowserWrapper(dir) {
  const binary = process.env.CHROMIUM_PATH ?? '/usr/bin/chromium'
  const path = join(dir, 'chromium-smoke.sh')
  writeFileSync(path, `#!/bin/sh\nexec ${binary} --disable-gpu "$@"\n`)
  chmodSync(path, 0o755)
  return path
}

async function startXvfb(dir) {
  if (existsSync(`/tmp/.X11-unix/X${XVFB_DISPLAY}`)) throw new Error(`display :${XVFB_DISPLAY} is busy`)
  const child = spawn('Xvfb', [`:${XVFB_DISPLAY}`, '-screen', '0', XVFB_SCREEN, '-nolisten', 'tcp'], { stdio: 'ignore' })
  await waitFor(() => existsSync(`/tmp/.X11-unix/X${XVFB_DISPLAY}`), 'Xvfb socket', STOP_TIMEOUT_MS)
  writeFileSync(join(dir, 'xvfb.pid'), String(child.pid))
  return child
}

const PROBE_SOURCE = `import { once } from 'node:events'
import { createServer } from 'node:http'
export const name = 'browser-smoke-probe'
export const inject = ['tools']
// Calls tool bodies directly: tools registered with \`when\` (browser_switch_profile) are not callable outside a model step.
export async function apply(ctx, config) {
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.headers.authorization !== 'Bearer ' + config.token) { response.statusCode = 401; response.end('{}'); return }
    if (request.method === 'GET') { response.end(JSON.stringify(ctx.tools.schemas().map((tool) => tool.name))); return }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const { name, args, cancelAfterMs } = JSON.parse(Buffer.concat(chunks).toString())
    try {
      const definition = ctx.tools.get(name)
      if (definition === undefined) throw new Error('unknown tool ' + name)
      const value = await definition.execute(args ?? {}, { signal: AbortSignal.timeout(cancelAfterMs ?? 30000) })
      response.end(JSON.stringify({ isError: false, content: [{ type: 'text', text: value.text ?? JSON.stringify(value) }] }))
    } catch (error) {
      response.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: String(error?.message ?? error) }] }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  console.log('Browser smoke probe: http://127.0.0.1:' + server.address().port)
  ctx.effect(() => () => new Promise((resolve) => server.close(resolve)))
}
`

/** Profile-level patch layer (rc.5 has no \`--patch\` option): adds the tool probe and nothing else. */
function writeProfilePatch(dir, dshHome, token) {
  const probePath = join(dir, 'probe.mjs')
  writeFileSync(probePath, PROBE_SOURCE)
  writeFileSync(join(dshHome, 'profiles/web/cordis.patch.yml'), [
    '- insert:', '    - id: browser-smoke-probe', `      name: ${JSON.stringify(pathToFileURL(probePath).href)}`,
    '      config:', `        token: ${JSON.stringify(token)}`, '',
  ].join('\n'))
}

/** Starts `dsh web` on the smoke port; returns the handle, probe URL and PID of the listener. */
async function startServer(ctx, extraEnv) {
  const env = { ...ctx.env, ...extraEnv }
  const child = spawn(process.execPath, [cli, 'web', '--port', String(SMOKE_PORT), '--no-open'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const state = { child, log: '' }
  child.stdout.on('data', (chunk) => { state.log += chunk })
  child.stderr.on('data', (chunk) => { state.log += chunk })
  try {
    state.probe = await waitFor(() => state.log.match(/Browser smoke probe: (http:\/\/127\.0\.0\.1:\d+)/)?.[1], 'probe startup')
    await waitFor(() => portListenerPid(SMOKE_PORT), 'listener on smoke port')
  } catch (error) {
    throw new Error(`${error.message}\n--- server log tail\n${state.log.split('\n').slice(-40).join('\n')}`)
  }
  return state
}

async function stopServer(state) {
  const pid = portListenerPid(SMOKE_PORT)
  if (pid !== undefined) process.kill(pid, 'SIGTERM')
  const gone = () => portListenerPid(SMOKE_PORT) === undefined
  try {
    await waitFor(gone, 'server stop', STOP_TIMEOUT_MS)
  } catch {
    const stuck = portListenerPid(SMOKE_PORT)
    if (stuck !== undefined) process.kill(stuck, 'SIGKILL')
    await waitFor(gone, 'server kill', STOP_TIMEOUT_MS)
  }
  if (state.child.exitCode === null) await delay(POLL_MS)
}

function makeToolCaller(probe, token) {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  return {
    async tool(name, toolArgs) {
      const response = await fetch(probe, { method: 'POST', headers, body: JSON.stringify({ name, args: toolArgs, cancelAfterMs: TOOL_TIMEOUT_MS }), signal: AbortSignal.timeout(TOOL_TIMEOUT_MS + STOP_TIMEOUT_MS) })
      const result = await response.json()
      const text = (result.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n')
      return { isError: result.isError === true, text }
    },
    async names() {
      return (await (await fetch(probe, { headers })).json())
    },
  }
}

function catalogProfiles(dshHome) {
  const path = join(dshHome, 'browserprofile', 'browser-profiles.json')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).profiles : []
}

function filesUnder(dir) {
  const out = spawnSync('find', ['.', '-type', 'f'], { cwd: dir, encoding: 'utf8' }).stdout
  return out.split('\n').filter(Boolean).sort()
}

async function stepsOneToFive(ctx, caller) {
  const { dshHome } = ctx
  const profileRoot = join(dshHome, 'browserprofile')
  const template = join(profileRoot, '_template')
  const templateGuard = (step) => expectEqual(`step ${step}: template never launched (pgrep -fc)`, templateProcessCount(template), 0)
  const before = listProcesses().filter((proc) => proc.args.includes(`--user-data-dir=${profileRoot}`)).length
  const created = await caller.tool('browser_create_profile', { name: 'smoke-a', description: 'smoke a' })
  await caller.tool('browser_create_profile', { name: 'smoke-b', description: 'smoke b' })
  const entry = catalogProfiles(dshHome).find((profile) => profile.name === 'smoke-a')
  record('step 1: create_profile ok', !created.isError, created.text)
  record('step 1: catalog has smoke-a with port in range or none yet', entry !== undefined && (entry.port === undefined || (entry.port >= PROFILE_PORT_MIN && entry.port <= PROFILE_PORT_MAX)), JSON.stringify(entry))
  const after = listProcesses().filter((proc) => proc.args.includes(`--user-data-dir=${profileRoot}`)).length
  expectEqual('step 1: no new chromium process', after, before)
  const copy = spawnSync('cmp', [join(pluginDir, 'profile-template/Default/Preferences'), join(template, 'Default/Preferences')]) // IDENT writes name/avatar into the copy, so the template is checked against the repo source
  expectEqual('step 1: template Preferences cmp repo profile-template', copy.status, 0)
  templateGuard(1)
  await stepTwo(ctx, caller)
  templateGuard(2)
  await stepThreeToFive(ctx, caller)
  templateGuard('3-5')
}

async function stepTwo(ctx, caller) {
  const launched = await caller.tool('browser_launch', { profile: 'smoke-a' })
  record('step 2: launch smoke-a connected', !launched.isError && /connected|tools are ready/i.test(launched.text), launched.text)
  const dir = join(ctx.dshHome, 'browserprofile', 'smoke-a')
  const prefs = JSON.parse(readFileSync(join(dir, 'Default/Preferences'), 'utf8'))
  record('step 2: developer mode on without manual toggle', JSON.stringify(prefs).includes('"developer_mode":true'))
  // The main browser carries --load-extension=<dir>; the id Chromium derives from it must equal the one computed here.
  const loaded = browsersFor(dir).map((proc) => proc.args.match(/--load-extension=(\S+)/)?.[1]).find(Boolean)
  const seenId = loaded === undefined ? undefined : extensionIdFromPath(realpathSync(loaded))
  record('step 2: extension id from launched chromium --load-extension equals computed id', seenId !== undefined && seenId === ctx.extensionId, `seen ${String(seenId)} (${String(loaded)}) computed ${ctx.extensionId}`)
}

async function stepThreeToFive(ctx, caller) {
  const switched = await caller.tool('browser_switch_profile', { name: 'smoke-b' })
  record('step 3: switch smoke-b connected', !switched.isError && /connected|now active|tools are ready/i.test(switched.text), switched.text)
  const dirA = join(ctx.dshHome, 'browserprofile', 'smoke-a')
  const dirB = join(ctx.dshHome, 'browserprofile', 'smoke-b')
  const report = await caller.tool('browser_status', {})
  record('step 3/4: status lists both browsers, active smoke-b', /smoke-a/.test(report.text) && /smoke-b/.test(report.text) && /smoke-b \[active\]/i.test(report.text) && !/smoke-a \[active\]/i.test(report.text), report.text)
  console.log(`INFO browser_status:\n${report.text}`)
  expectEqual('step 3: smoke-a still has one browser', browsersFor(dirA).length, 1)
  const portMap = () => catalogProfiles(ctx.dshHome).map((profile) => `${profile.name}:${profile.port}`).sort()
  const portsBefore = portMap()
  const again = await caller.tool('browser_launch', { profile: 'smoke-b' })
  expectEqual('step 5: relaunch keeps every profile port (FIX1)', portMap(), portsBefore)
  record('step 5: relaunch smoke-b ok', !again.isError, again.text)
  expectEqual('step 5: smoke-b still one browser', browsersFor(dirB).length, 1)
  expectEqual('step 5: smoke-a still one browser', browsersFor(dirA).length, 1)
}

function stepSix(ctx, profileHint, token) {
  const url = `${LOOPBACK}/ext/profile/resolve`
  const id = ctx.extensionId
  const ext = `chrome-extension://${id}`
  const body = JSON.stringify({ protocolVersion: 1, installId: randomUUID(), profileHint, extensionId: id, extensionVersion: ctx.extensionVersion })
  const postRaw = (headers) => rawResponse(['-X', 'POST', '-H', 'content-type: application/json', ...headers.flatMap((header) => ['-H', header]), '--data', body, url])
  const post = (headers) => codeOf(postRaw(headers))
  const evilRaw = postRaw([`Origin: ${EVIL_ORIGIN}`])
  const evil = codeOf(evilRaw)
  record(`step 6: evil origin POST -> 401${fenceNote}`, evil === '401' || (runtime === 'source' && evil === '403'), `got ${evil}`)
  record('step 6: evil origin POST has no access-control-allow-* header', !hasAllowHeader(evilRaw), evilRaw)
  const preflight = curl(['-i', '-X', 'OPTIONS', '-H', `Origin: ${ext}`, url])
  expectEqual('step 6: OPTIONS extension origin -> 204', preflight.match(/^HTTP\/\S+ (\d+)/)?.[1], '204')
  record('step 6: OPTIONS has no allow-credentials', !/access-control-allow-credentials/i.test(preflight), preflight)
  expectEqual('step 6: Host domain without token -> 401', post([`Origin: ${ext}`, `Host: ${TRUSTED_HOST}`]), '401')
  expectEqual('step 6: X-Forwarded-For without token -> 401', post([`Origin: ${ext}`, 'X-Forwarded-For: 1.2.3.4']), '401')
  const valid = post([`Origin: ${ext}`, 'X-Forwarded-For: 1.2.3.4', `X-Dsh-Bridge-Token: ${token}`])
  record('step 6: forwarded + correct token -> not 401', valid !== '401' && valid !== '000', valid)
  console.log(`INFO step 6 extra: valid token status ${valid}, loopback no token ${post([`Origin: ${ext}`])}, domain host + token ${post([`Origin: ${ext}`, `Host: ${TRUSTED_HOST}`, `X-Dsh-Bridge-Token: ${token}`])}`)
}

async function stepSeven(ctx, token) {
  const off = await startServer(ctx, { DSH_BROWSER_PROFILES: 'off' })
  try {
    const caller = makeToolCaller(off.probe, token)
    const names = (await caller.names()).filter((name) => name.startsWith('browser_launch') || name === 'browser_close' || /^browser_(create_profile|switch_profile|status)$/.test(name))
    expectEqual('step 7: off exposes only launch and close of the profile tool set', names.sort(), ['browser_close', 'browser_launch'])
    const routeRaw = rawResponse(['-X', 'POST', '-H', `Origin: chrome-extension://${ctx.extensionId}`, '-H', `X-Dsh-Bridge-Token: ${token}`, '-H', 'content-type: application/json', '--data', '{}', `${LOOPBACK}/ext/profile/resolve`])
    const route = codeOf(routeRaw)
    record('step 7: absent route has no access-control-allow-* header', !hasAllowHeader(routeRaw), routeRaw)
    record(`step 7: resolve route not served when off (plan says 404; harness answers ${ROUTE_ABSENT_STATUSES.join('/')})`, ROUTE_ABSENT_STATUSES.includes(route), `got ${route}`)
  } finally {
    await stopServer(off)
  }
}

function leftovers(dshHome) {
  const profileRoot = join(dshHome, 'browserprofile')
  return listProcesses().filter((proc) => proc.args.includes(`--user-data-dir=${profileRoot}`))
}

async function cleanupBrowsers(dshHome) {
  for (const proc of leftovers(dshHome)) {
    try { process.kill(proc.pid, 'SIGTERM') } catch { /* already gone */ }
  }
  await delay(POLL_MS * 5)
  for (const proc of leftovers(dshHome)) {
    try { process.kill(proc.pid, 'SIGKILL') } catch { /* already gone */ }
  }
}

function prepare() {
  if (portListenerPid(SMOKE_PORT) !== undefined) throw new Error(`port ${SMOKE_PORT} is busy; stop that server first (not touched by this script)`)
  if (!existsSync(join(extensionDist, 'manifest.json'))) throw new Error('extension dist missing: run pnpm --filter dsh-browser-extension run build')
  if (!existsSync(cli)) throw new Error(`dsh bin not found: ${cli}`)
  const base = join(home, '.artifacts-dsh-smoke')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'run-'))
  const dshHome = join(dir, 'home')
  const runtimeTmp = join(dir, 'tmp')
  mkdirSync(runtimeTmp)
  cpSync(extensionDist, join(dshHome, 'browser-extension'), { recursive: true })
  const extensionDir = realpathSync(join(dshHome, 'browser-extension'))
  const token = randomUUID()
  const env = {
    ...process.env,
    DSH_HOME: dshHome, DSH_EXT_TOKEN: token, TMPDIR: runtimeTmp, DSH_TELEMETRY_DISABLED: '1', DSH_BROWSER_BIN: writeBrowserWrapper(dir), DISPLAY: `:${XVFB_DISPLAY}`,
    DSH_BROWSER_TRUSTED_HOSTS: TRUSTED_HOST,
  }
  for (const name of ['DSH_BROWSER_SESSION_WORKSPACE', 'DSH_BROWSER_PROFILES', 'DSH_BROWSER_PROFILE', 'DSH_BROWSER_EXTENSION_DIR']) delete env[name]
  const extensionVersion = JSON.parse(readFileSync(join(extensionDist, 'manifest.json'), 'utf8')).version
  return { dir, dshHome, env, token, extensionId: extensionIdFromPath(extensionDir), extensionVersion }
}

/** Step 5b: SIGTERM smoke-a's main pid (no window manager on Xvfb); smoke-b must keep its pid and its connection. */
async function stepClose(ctx, caller) {
  const dir = (name) => join(ctx.dshHome, 'browserprofile', name)
  const [a, b] = [browsersFor(dir('smoke-a'))[0]?.pid, browsersFor(dir('smoke-b'))[0]?.pid]
  process.kill(a, 'SIGTERM') // throws (smoke aborts, FAIL) when smoke-a has no main pid
  await waitFor(() => browsersFor(dir('smoke-a')).length === 0, 'smoke-a exit', STOP_TIMEOUT_MS).catch(() => undefined)
  const report = await delay(POLL_MS * 10).then(() => caller.tool('browser_status', {}))
  record('step 5b: closing smoke-a leaves smoke-b main pid alive and connected', b !== undefined && browsersFor(dir('smoke-a')).length === 0 && browsersFor(dir('smoke-b'))[0]?.pid === b && /smoke-b[^\n]*: connected/i.test(report.text), report.text)
}

async function runSource(ctx, server) {
  const caller = makeToolCaller(server.probe, ctx.token)
  await stepsOneToFive(ctx, caller)
  await stepClose(ctx, caller)
  stepSix(ctx, 'smoke-b', ctx.token)
  await caller.tool('browser_close', {})
  await waitFor(() => browsersFor(join(ctx.dshHome, 'browserprofile', 'smoke-a'), true).length === 0, 'smoke-a exit', STOP_TIMEOUT_MS).catch(() => undefined)
  return caller
}

function stepsEightNine(ctx, installInfoBefore) {
  const profileRoot = join(ctx.dshHome, 'browserprofile')
  expectEqual('step 8: no chromium with smoke user-data-dir left', leftovers(ctx.dshHome).map((proc) => proc.pid), [])
  const info = join(home, '.dsh/browser-extension/install-info.json')
  record('step 8: ~/.dsh/browser-extension/install-info.json still exists', existsSync(info) && statSync(info).mtimeMs === installInfoBefore, info)
  expectEqual('step 9: template has exactly three files', filesUnder(join(profileRoot, '_template')), TEMPLATE_FILES)
  expectEqual('step 9: template never launched (pgrep -fc)', templateProcessCount(join(profileRoot, '_template')), 0)
}

async function main() {
  const ctx = prepare()
  const installInfo = join(home, '.dsh/browser-extension/install-info.json')
  const installInfoBefore = existsSync(installInfo) ? statSync(installInfo).mtimeMs : -1
  console.log(`INFO runtime=${runtime} cli=${cli} run dir=${ctx.dir}`)
  runCli(ctx.env, ['plugin', '--profile', 'web', 'add', '-w', `@yuxianglin/dsh-bridge-browser@link:${pluginDir}`])
  writeProfilePatch(ctx.dir, ctx.dshHome, ctx.token)
  let server
  const xvfb = await startXvfb(ctx.dir)
  try {
    server = await startServer(ctx, {})
    await waitFor(() => !['000', '404'].includes(status(['-X', 'OPTIONS', '-H', `Origin: chrome-extension://${ctx.extensionId}`, `${LOOPBACK}/ext/profile/resolve`])), 'resolve route mounted')
    if (runtime === 'source') {
      await runSource(ctx, server)
    } else {
      stepSix(ctx, 'default', ctx.token)
    }
    await stopServer(server)
    server = undefined
    await stepSeven(ctx, ctx.token)
    if (runtime === 'source') stepsEightNine(ctx, installInfoBefore)
  } catch (error) {
    record(`smoke aborted: ${error.message}`, false)
    if (server !== undefined) console.log(`--- server log tail\n${server.log.split('\n').slice(-40).join('\n')}`)
  } finally {
    if (portListenerPid(SMOKE_PORT) !== undefined) await stopServer(server ?? { child: { exitCode: 0 } })
    await cleanupBrowsers(ctx.dshHome)
    if (xvfb.pid !== undefined) process.kill(xvfb.pid, 'SIGTERM')
    if (!flag('--keep')) rmSync(dirname(ctx.dshHome), { recursive: true, force: true })
  }
  const failed = results.filter((result) => !result.ok)
  console.log(`SMOKE ${runtime}: ${results.length - failed.length}/${results.length} passed`)
  process.exitCode = failed.length === 0 ? 0 : 1
}

await main()
