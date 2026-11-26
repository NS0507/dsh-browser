/**
 * `browser_launch`: an agent-invoked tool that opens a Chromium-family browser
 * with the dsh extension loaded and waits until the extension has connected to
 * the bridge.
 *
 * Why a tool and not a startup feature: the harness should only spawn a
 * browser when a task actually needs one. The agent's flow becomes
 * `browser_launch` → `browser_snapshot` / `browser_click` / ... and nothing
 * happens at plugin boot.
 *
 * Why two phases: the extension opens its `/ext/bridge` WebSocket only from a
 * `dsh-panel` port, which exists only while `panel/index.html` is loaded. A
 * browser started with `--load-extension` therefore never connects by itself,
 * and opening the panel in the very first launch races the service worker.
 * The working sequence is: start the browser, let the service worker settle,
 * then open the panel page on the running instance.
 *
 * This module is self-contained on purpose (upstream is open source): it
 * reads its tunables from environment variables instead of the plugin config,
 * owns its system-prompt line, and is wired into the plugin with a single
 * registration call, so upstream releases merge with minimal conflict.
 *
 * `browser_close` closes only the browser this module started (tracked by its
 * process), never one the user opened.
 *
 * Environment:
 * - `DSH_BROWSER_BIN`: browser executable; empty probes PATH.
 * - `DSH_BROWSER_EXTENSION_DIR`: unpacked extension dir; defaults to `<dsh-home>/browser-extension`.
 * - `DSH_BROWSER_PROFILE`: `--user-data-dir`; empty keeps the default profile (login state).
 *
 * @module
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, realpathSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Tool name exposed to the model. */
export const BROWSER_LAUNCH_TOOL = 'browser_launch'

/** Companion tool that closes a browser `browser_launch` started. */
export const BROWSER_CLOSE_TOOL = 'browser_close'

/** Chromium-family binaries probed on PATH, in order. */
const BROWSER_CANDIDATES = [
  'chromium',
  'chromium-browser',
  'google-chrome',
  'google-chrome-stable',
  'microsoft-edge',
  'brave-browser',
] as const

/** Settle time for a freshly started browser's extension service worker. */
const DEFAULT_SETTLE_MS = 6_000

/** Default budget waiting for the bridge connection after the panel opens. */
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000

/** Poll cadence while waiting for the connection. */
const POLL_MS = 500

/** Budget for an owned browser to exit after SIGTERM before SIGKILL. */
const CLOSE_GRACE_MS = 5_000

/** Resolved launcher settings. */
export interface LaunchSettings {
  browserBin: string
  extensionDir: string
  profile: string
}

/** A process this module spawned. */
export interface SpawnedProcess {
  readonly pid: number | undefined
  /** Still running (a launcher that forwarded to an existing instance exits quickly). */
  alive: () => boolean
  /** Terminate the process and its process group. */
  kill: (signal: NodeJS.Signals) => void
}

/** Host side effects, injectable for tests. */
export interface LaunchDeps {
  isConnected: () => boolean
  spawn: (command: string, args: string[]) => SpawnedProcess
  findBinary: (configured: string) => string | undefined
  extensionExists: (dir: string) => boolean
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  settleMs: number
}

/** Settings from the environment (see module docs). */
export function launchSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): LaunchSettings {
  return {
    browserBin: env.DSH_BROWSER_BIN?.trim() ?? '',
    extensionDir: env.DSH_BROWSER_EXTENSION_DIR?.trim() || dshHomePath('browser-extension'),
    profile: env.DSH_BROWSER_PROFILE?.trim() ?? '',
  }
}

/** Chromium derives an unpacked (key-less) extension id from SHA-256 of its absolute path. */
export function extensionIdFromPath(absolutePath: string): string {
  const hex = createHash('sha256').update(absolutePath).digest('hex').slice(0, 32)
  return [...hex].map(ch => String.fromCharCode(97 + Number.parseInt(ch, 16))).join('')
}

/** `chrome-extension://<id>/panel/index.html` for the unpacked extension dir. */
export function panelUrl(extensionDir: string): string {
  let absolute = extensionDir
  try { absolute = realpathSync(extensionDir) } catch { /* keep as given */ }
  return `chrome-extension://${extensionIdFromPath(absolute)}/panel/index.html`
}

function profileArgs(profile: string): string[] {
  return profile === '' ? [] : [`--user-data-dir=${profile}`]
}

/** Phase-1 argv (after the binary): start or reuse the browser with the extension loaded. */
export function startArgs(settings: LaunchSettings): string[] {
  return [
    ...profileArgs(settings.profile),
    '--no-first-run',
    '--no-default-browser-check',
    `--load-extension=${settings.extensionDir}`,
    'about:blank',
  ]
}

/** Phase-2 argv: open the panel on the running instance (wakes the bridge). */
export function panelArgs(settings: LaunchSettings): string[] {
  return [...profileArgs(settings.profile), panelUrl(settings.extensionDir)]
}

/** First executable found on PATH among the Chromium-family candidates. */
export function findBrowserBinary(configured: string): string | undefined {
  if (configured !== '') return configured
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    for (const name of BROWSER_CANDIDATES) {
      const candidate = join(dir, name)
      try {
        accessSync(candidate, fsConstants.X_OK)
        return candidate
      } catch { /* next */ }
    }
  }
  return undefined
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = (): void => { clearTimeout(timer); reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Production dependencies. */
export function defaultLaunchDeps(isConnected: () => boolean): LaunchDeps {
  return {
    isConnected,
    spawn: (command, args) => {
      // detached: the browser leads its own process group, so close() can
      // terminate its helper processes together and dsh never waits on it.
      const child = spawn(command, args, { detached: true, stdio: 'ignore' })
      child.on('error', () => { /* surfaced by the connection timeout */ })
      child.unref()
      return {
        pid: child.pid,
        alive: () => child.exitCode === null && child.signalCode === null && child.pid !== undefined,
        kill: (signal) => {
          if (child.pid === undefined) return
          try {
            process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal)
          } catch {
            try { child.kill(signal) } catch { /* already gone */ }
          }
        },
      }
    },
    findBinary: findBrowserBinary,
    extensionExists: dir => existsSync(join(dir, 'manifest.json')),
    sleep: abortableSleep,
    settleMs: DEFAULT_SETTLE_MS,
  }
}

/**
 * Per-plugin launcher state: the browser this module owns (if any) and the
 * in-flight launch, so concurrent calls share one launch instead of opening
 * several windows.
 */
export class LaunchState {
  owned: SpawnedProcess | undefined
  inflight: Promise<LaunchResult> | undefined

  /** The owned browser, dropping it once it has exited. */
  ownedAlive(): SpawnedProcess | undefined {
    if (this.owned !== undefined && !this.owned.alive()) this.owned = undefined
    return this.owned
  }
}

/** Outcome reported back to the model. */
export interface LaunchResult {
  status: 'already-connected' | 'connected'
  text: string
}

async function waitForConnection(deps: LaunchDeps, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (deps.isConnected()) return true
    await deps.sleep(POLL_MS, signal)
  }
  return deps.isConnected()
}

/**
 * Ensure a browser with the extension is running and connected.
 * Idempotent: returns immediately when the bridge already has a connection,
 * and concurrent calls share one in-flight launch.
 */
export function launchBrowser(
  settings: LaunchSettings,
  deps: LaunchDeps,
  options: { timeoutMs: number; signal: AbortSignal },
  state: LaunchState = new LaunchState(),
): Promise<LaunchResult> {
  if (deps.isConnected()) {
    return Promise.resolve({ status: 'already-connected', text: 'The browser extension is already connected; browser_* tools are ready.' })
  }
  if (state.inflight !== undefined) return state.inflight
  const run = doLaunch(settings, deps, options, state).finally(() => { state.inflight = undefined })
  state.inflight = run
  return run
}

async function doLaunch(
  settings: LaunchSettings,
  deps: LaunchDeps,
  options: { timeoutMs: number; signal: AbortSignal },
  state: LaunchState,
): Promise<LaunchResult> {
  const bin = deps.findBinary(settings.browserBin)
  if (bin === undefined) {
    throw new Error('No Chromium-family browser found on PATH. Install Chromium/Chrome or set DSH_BROWSER_BIN.')
  }
  if (!deps.extensionExists(settings.extensionDir)) {
    throw new Error(`The dsh browser extension is not installed at ${settings.extensionDir} (no manifest.json). `
      + 'Install it or set DSH_BROWSER_EXTENSION_DIR.')
  }

  // Phase 1: start the browser with the extension loaded, unless the browser
  // we launched earlier is still running (then only the panel is missing).
  // A launcher that forwards to an already-running instance exits at once,
  // so a process still alive after the settle time is a browser we own.
  if (state.ownedAlive() === undefined) {
    const child = deps.spawn(bin, startArgs(settings))
    await deps.sleep(deps.settleMs, options.signal)
    if (child.alive()) state.owned = child
    if (deps.isConnected()) return connected(bin)
  }

  // Phase 2: open the panel page; its `dsh-panel` port triggers the handshake.
  deps.spawn(bin, panelArgs(settings))
  if (await waitForConnection(deps, options.timeoutMs, options.signal)) return connected(bin)

  throw new Error(`Launched ${bin} but the extension did not connect within ${String(options.timeoutMs)} ms. `
    + 'Branded Google Chrome 137+ ignores --load-extension; use Chromium or load the extension once manually, '
    + 'then open its side panel.')
}

/** Outcome of {@link closeBrowser}. */
export interface CloseResult {
  status: 'closed' | 'not-owned'
  text: string
}

/**
 * Close the browser `browser_launch` started. A browser the user opened
 * themselves is never touched.
 */
export async function closeBrowser(deps: LaunchDeps, state: LaunchState): Promise<CloseResult> {
  const owned = state.ownedAlive()
  if (owned === undefined) {
    return {
      status: 'not-owned',
      text: 'No browser launched by browser_launch is running; the user\'s own browser was left open.',
    }
  }
  owned.kill('SIGTERM')
  const deadline = Date.now() + CLOSE_GRACE_MS
  const signal = new AbortController().signal
  while (owned.alive() && Date.now() < deadline) await deps.sleep(POLL_MS, signal)
  if (owned.alive()) owned.kill('SIGKILL')
  state.owned = undefined
  return { status: 'closed', text: 'Closed the browser started by browser_launch.' }
}

function connected(bin: string): LaunchResult {
  return { status: 'connected', text: `Opened ${bin} and the browser extension is connected; browser_* tools are ready.` }
}

/**
 * Register `browser_launch` and its system-prompt hint.
 * @param ctx - Cordis context with the tools service (systemPrompt optional).
 * @param bridge - anything exposing the bridge connection state.
 * @param deps - test override; production uses {@link defaultLaunchDeps}.
 * @returns a disposer for the caller's effect.
 */
export function registerBrowserLaunchTool(
  ctx: Context,
  bridge: { hasConnection(): boolean },
  deps: LaunchDeps = defaultLaunchDeps(() => bridge.hasConnection()),
): () => void {
  const state = new LaunchState()
  const textOutput = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string', required: true } },
    },
    render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: (value as { text: string }).text }],
  } as const
  const tool = defineTool({
    name: BROWSER_LAUNCH_TOOL,
    description: 'Open the user\'s Chromium/Chrome browser with the dsh extension and wait until it connects to the bridge. '
      + 'Call this first whenever a browser_* tool fails with "no browser extension is connected", or before starting a '
      + 'browser task when no browser is connected. Safe to call repeatedly: returns immediately when already connected. '
      + 'Afterwards use browser_open_tab / browser_navigate, browser_snapshot, browser_click, etc.',
    parameters: {
      timeoutMs: {
        type: 'number',
        description: `How long to wait for the extension to connect after opening the panel. Defaults to ${String(DEFAULT_CONNECT_TIMEOUT_MS)}.`,
      },
    },
    timeoutMs: DEFAULT_SETTLE_MS + DEFAULT_CONNECT_TIMEOUT_MS * 4,
    output: textOutput,
    execute: async (args, exec) => {
      const a = args as { timeoutMs?: number }
      const timeoutMs = typeof a.timeoutMs === 'number' && a.timeoutMs > 0
        ? Math.min(a.timeoutMs, DEFAULT_CONNECT_TIMEOUT_MS * 4)
        : DEFAULT_CONNECT_TIMEOUT_MS
      const result = await launchBrowser(launchSettingsFromEnv(), deps, { timeoutMs, signal: exec.signal }, state)
      return { text: result.text }
    },
  })
  const closeTool = defineTool({
    name: BROWSER_CLOSE_TOOL,
    description: `Close the browser that ${BROWSER_LAUNCH_TOOL} opened, freeing its resources. Call this once the browser task is `
      + 'finished. It never closes a browser the user opened themselves. Call browser_launch again if a later task needs the browser.',
    parameters: {},
    timeoutMs: CLOSE_GRACE_MS * 2,
    output: textOutput,
    execute: async () => ({ text: (await closeBrowser(deps, state)).text }),
  })
  const disposers = [ctx.tools.register(tool), ctx.tools.register(closeTool)]

  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt !== undefined) {
    disposers.push(systemPrompt.section({
      name: 'tool:bridge-browser-launch',
      order: 108,
      text: () => `If no browser extension is connected, call ${BROWSER_LAUNCH_TOOL} to open the browser before using other browser_* tools. `
        + `When the browser task is finished, call ${BROWSER_CLOSE_TOOL} so the launched browser does not keep running.`,
    }))
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose()
    // Plugin unload: do not leave a browser we started running behind.
    void closeBrowser(deps, state)
  }
}
