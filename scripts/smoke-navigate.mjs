/**
 * Real-Chromium smoke test (Fork addition): the FIRST browser_navigate after browser_launch, then close-one.
 *
 * Calls the tool path as an agent (sessionId = agent id), exactly like the harness does, and asserts that the
 * very first action after launch is not rejected with "The controlled tab was closed". Offline, a net error
 * page in the bound tab is accepted. Then closes profile A by name and checks B stays alive and connected.
 * Runs under a throwaway DSH_HOME in `$HOME/.artifacts-dsh-smoke` like smoke-profiles.mjs (a repo-local .artifacts path never connects the extension; deleted at the end). Stops processes by PID only.
 *
 * Usage: `node scripts/smoke-navigate.mjs [--harness <bin.js>] [--keep]`.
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
const STARTUP_TIMEOUT_MS = 90_000
const POLL_MS = 200
const STOP_TIMEOUT_MS = 20_000
const TOOL_TIMEOUT_MS = 120_000
const XVFB_DISPLAY = 78
const XVFB_SCREEN = '1280x800x24'
const AGENT_ID = 'smoke-agent'
const harnessBin = join(home, '.artifacts-dsh-spike/harness/apps/cli/lib/bin.js')
const cli = process.argv.includes('--harness') ? process.argv[process.argv.indexOf('--harness') + 1] : harnessBin
const results = []
const record = (label, ok, detail = '') => {
  results.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail === '' ? '' : ` :: ${detail}`}`)
}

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


function curl(curlArgs) {
  return spawnSync('curl', ['-s', '--max-time', '20', ...curlArgs], { encoding: 'utf8' }).stdout
}
const status = (curlArgs) => curl(['-o', '/dev/null', '-w', '%{http_code}', ...curlArgs])


function runCli(env, cliArgs) {
  const result = spawnSync(process.execPath, [cli, ...cliArgs], { cwd: root, env, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`dsh ${cliArgs.join(' ')} failed: ${result.stdout}${result.stderr}`)
}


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
    const { name, args, cancelAfterMs, agentId } = JSON.parse(Buffer.concat(chunks).toString())
    try {
      const definition = ctx.tools.get(name)
      if (definition === undefined) throw new Error('unknown tool ' + name)
      const value = await definition.execute(args ?? {}, { signal: AbortSignal.timeout(cancelAfterMs ?? 30000), ...(agentId === undefined ? {} : { agent: { id: agentId } }) })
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
    async tool(name, toolArgs, agentId) {
      const response = await fetch(probe, { method: 'POST', headers, body: JSON.stringify({ name, args: toolArgs, cancelAfterMs: TOOL_TIMEOUT_MS, agentId }), signal: AbortSignal.timeout(TOOL_TIMEOUT_MS + STOP_TIMEOUT_MS) })
      const result = await response.json()
      const text = (result.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n')
      return { isError: result.isError === true, text }
    },
    async names() {
      return (await (await fetch(probe, { headers })).json())
    },
  }
}

const leftovers = (dshHome) => listProcesses().filter((proc) => proc.args.includes(`--user-data-dir=${join(dshHome, 'browserprofile')}`))

async function cleanupBrowsers(dshHome) {
  for (const proc of leftovers(dshHome)) { try { process.kill(proc.pid, 'SIGTERM') } catch { /* gone */ } }
  await delay(POLL_MS * 5)
  for (const proc of leftovers(dshHome)) { try { process.kill(proc.pid, 'SIGKILL') } catch { /* gone */ } }
}

function prepare() {
  if (portListenerPid(SMOKE_PORT) !== undefined) throw new Error(`port ${SMOKE_PORT} is busy (BLOCKED); not touched by this script`)
  if (!existsSync(join(extensionDist, 'manifest.json'))) throw new Error('extension dist missing: build extensions/dsh-browser first')
  if (!existsSync(cli)) throw new Error(`dsh bin not found: ${cli}`)
  const base = join(home, '.artifacts-dsh-smoke')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'run-'))
  const dshHome = join(dir, 'home')
  mkdirSync(join(dir, 'tmp'))
  cpSync(extensionDist, join(dshHome, 'browser-extension'), { recursive: true })
  const token = randomUUID()
  const env = { ...process.env, DSH_HOME: dshHome, DSH_EXT_TOKEN: token, TMPDIR: join(dir, 'tmp'), DSH_TELEMETRY_DISABLED: '1', DSH_BROWSER_BIN: writeBrowserWrapper(dir), DISPLAY: `:${XVFB_DISPLAY}`, DSH_BROWSER_TRUSTED_HOSTS: 'iamdead.men' }
  for (const name of ['DSH_BROWSER_SESSION_WORKSPACE', 'DSH_BROWSER_PROFILES', 'DSH_BROWSER_PROFILE', 'DSH_BROWSER_EXTENSION_DIR']) delete env[name]
  return { dir, dshHome, env, token }
}

async function scenario(ctx, caller) {
  const dir = (name) => join(ctx.dshHome, 'browserprofile', name)
  await caller.tool('browser_create_profile', { name: 'nav-a', description: 'a' })
  await caller.tool('browser_create_profile', { name: 'nav-b', description: 'b' })
  const launched = await caller.tool('browser_launch', { profile: 'nav-a' })
  record('launch nav-a connected', !launched.isError, launched.text)
  const nav = await caller.tool('browser_navigate', { url: 'https://google.com' }, AGENT_ID) // very first action after launch
  record('first browser_navigate is not "controlled tab was closed"', !/controlled tab was closed/i.test(nav.text), nav.text)
  await delay(4000)
  const tabs = await caller.tool('browser_list_tabs', {}, AGENT_ID)
  record('bound tab is google (or a net error page when offline)', /google\.com|chrome-error|ERR_/i.test(tabs.text), tabs.text)
  record('navigate succeeded (or reported a net error, not a binding error)', !nav.isError || /ERR_|net::|timed out|google/i.test(nav.text), nav.text)
  record('launch nav-b ok', !(await caller.tool('browser_launch', { profile: 'nav-b' })).isError)
  const [a, b] = [browsersFor(dir('nav-a'))[0]?.pid, browsersFor(dir('nav-b'))[0]?.pid]
  const closed = await caller.tool('browser_close', { profile: 'nav-a' })
  await waitFor(() => browsersFor(dir('nav-a'), true).length === 0, 'nav-a exit', STOP_TIMEOUT_MS).catch(() => undefined)
  const report = await caller.tool('browser_status', {})
  record('close profile nav-a leaves nav-b alive and connected', a !== undefined && !closed.isError && browsersFor(dir('nav-a'), true).length === 0 && browsersFor(dir('nav-b'))[0]?.pid === b && /nav-b[^\n]*connected/i.test(report.text), `${closed.text}\n${report.text}`)
  await caller.tool('browser_close', {})
}

async function main() {
  const ctx = prepare()
  console.log(`INFO cli=${cli} run dir=${ctx.dir}`)
  runCli(ctx.env, ['plugin', '--profile', 'web', 'add', '-w', `@yuxianglin/dsh-bridge-browser@link:${pluginDir}`])
  writeProfilePatch(ctx.dir, ctx.dshHome, ctx.token)
  let server
  const xvfb = await startXvfb(ctx.dir)
  try {
    server = await startServer(ctx, {})
    await waitFor(() => !['000', '404'].includes(status(['-X', 'OPTIONS', '-H', 'Origin: chrome-extension://x', `http://127.0.0.1:${SMOKE_PORT}/ext/profile/resolve`])), 'resolve route mounted')
    await scenario(ctx, makeToolCaller(server.probe, ctx.token))
  } catch (error) {
    record(`smoke aborted: ${error.message}`, false)
    if (server !== undefined) console.log(`--- server log tail\n${server.log.split('\n').slice(-40).join('\n')}`)
  } finally {
    if (server !== undefined && portListenerPid(SMOKE_PORT) !== undefined) await stopServer(server)
    await cleanupBrowsers(ctx.dshHome)
    if (xvfb.pid !== undefined) process.kill(xvfb.pid, 'SIGTERM')
    if (!process.argv.includes('--keep')) rmSync(dirname(ctx.dshHome), { recursive: true, force: true })
  }
  const failed = results.filter((result) => !result.ok)
  console.log(`SMOKE navigate: ${results.length - failed.length}/${results.length} passed`)
  process.exitCode = failed.length === 0 ? 0 : 1
}

await main()
