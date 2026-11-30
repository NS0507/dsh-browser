/**
 * Resolve client for the per-profile bridge.
 *
 * Why: a browser that dsh opens for a named profile carries `?profile=<name>`
 * in its side-panel URL. The panel cannot know which loopback port that
 * profile's listener uses, so the service worker asks the main bridge
 * (`POST /ext/profile/resolve`) and then connects to the answer. Any failure
 * is reported as a warning and the caller falls back to the main bridge, so a
 * broken resolve never leaves the panel without a connection.
 *
 * The answer is validated before use: only a loopback `ws:` bridge URL on the
 * bridge path is accepted, so a hostile or confused server cannot redirect the
 * extension off-machine. The hint is read only from this extension's own panel
 * URL and is never persisted; only the random install id is stored.
 *
 * @module
 */

import { isLoopbackBridgeUrl } from '@yuxianglin/dsh-bridge-browser/src/protocol.ts'

/** `chrome.storage.local` key holding the random per-install identifier. */
export const INSTALL_ID_KEY = 'dshInstallId'
/** Path of the resolve endpoint on the main bridge's web server. */
export const RESOLVE_PATH = '/ext/profile/resolve'
/** Header carrying the bridge token, same name the bridge checks. */
export const TOKEN_HEADER = 'x-dsh-bridge-token'
/** How long one resolve attempt may take. */
export const RESOLVE_TIMEOUT_MS = 5_000
/** Extra attempts after the first, for network errors, timeouts and 503. */
export const RESOLVE_RETRIES = 2
/** Pause between attempts. Client errors are never retried. */
export const RESOLVE_RETRY_DELAY_MS = 500

const PROTOCOL_VERSION = 1
const HTTP_OK = 200
const HTTP_UNAVAILABLE = 503
const PANEL_PATH = '/panel/index.html'
const PROFILE_PARAM = 'profile'
const PROFILE_HINT_PATTERN = /^[a-z0-9_-]{1,64}$/
const INSTALL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const EXTENSION_SCHEME = 'chrome-extension:'
const SCHEME_MAP: Readonly<Record<string, string>> = { 'ws:': 'http:', 'wss:': 'https:' }

/** Side effects the client needs; all injectable so tests run offline. */
export interface ResolveClientDeps {
  fetch: typeof fetch
  storage: Pick<chrome.storage.StorageArea, 'get' | 'set'>
  randomUUID(): string
  extensionId: string
  extensionVersion: string
  timeoutMs: number
  sleep(ms: number): Promise<void>
}

/** Outcome of one resolve: the profile bridge to use, or why to fall back. */
export type ResolveResult = { ok: true; bridgeUrl: string; profile: string } | { ok: false; warning: string }

type Attempt = { kind: 'done'; result: ResolveResult } | { kind: 'transient'; warning: string }

/**
 * Read the profile hint from this extension's own panel URL.
 *
 * @param senderUrl - URL of the page that opened the port.
 * @param extensionId - id of this extension.
 * @returns the profile name, or `undefined` for any other URL or a bad name.
 */
export function profileHintFromUrl(senderUrl: string | undefined, extensionId: string): string | undefined {
  if (senderUrl === undefined) return undefined
  let parsed: URL
  try {
    parsed = new URL(senderUrl)
  } catch {
    return undefined
  }
  if (parsed.protocol !== EXTENSION_SCHEME || parsed.hostname !== extensionId || parsed.pathname !== PANEL_PATH) return undefined
  const hint = parsed.searchParams.get(PROFILE_PARAM)
  return hint !== null && PROFILE_HINT_PATTERN.test(hint) ? hint : undefined
}

/**
 * Derive the resolve endpoint from the main bridge URL.
 *
 * @param mainBridgeUrl - `ws:` or `wss:` URL of the main bridge.
 * @returns the matching `http(s)` URL with the resolve path, or `undefined`.
 */
export function resolveEndpoint(mainBridgeUrl: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(mainBridgeUrl)
  } catch {
    return undefined
  }
  const protocol = SCHEME_MAP[parsed.protocol]
  if (protocol === undefined) return undefined
  return `${protocol}//${parsed.host}${RESOLVE_PATH}`
}

/**
 * Return the stored install id, creating and storing one on first use.
 *
 * @param deps - storage and id generator.
 * @returns a stable UUID for this extension install.
 */
export async function getOrCreateInstallId(deps: ResolveClientDeps): Promise<string> {
  const stored = (await deps.storage.get(INSTALL_ID_KEY))[INSTALL_ID_KEY]
  if (typeof stored === 'string' && INSTALL_ID_PATTERN.test(stored)) return stored
  const created = deps.randomUUID()
  await deps.storage.set({ [INSTALL_ID_KEY]: created })
  return created
}

function failure(warning: string): ResolveResult {
  return { ok: false, warning }
}

function readBridge(body: unknown): { url: string; profile: unknown } | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const { bridge, profile } = body as { bridge?: unknown; profile?: unknown }
  if (typeof bridge !== 'object' || bridge === null) return undefined
  const { url } = bridge as { url?: unknown }
  return typeof url === 'string' ? { url, profile } : undefined
}

async function interpret(response: Response, profileHint: string): Promise<Attempt> {
  if (response.status === HTTP_UNAVAILABLE) return { kind: 'transient', warning: `HTTP ${String(response.status)}` }
  if (response.status !== HTTP_OK) return { kind: 'done', result: failure(`HTTP ${String(response.status)}`) }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { kind: 'done', result: failure('invalid resolve response') }
  }
  const bridge = readBridge(body)
  if (bridge === undefined || !isLoopbackBridgeUrl(bridge.url)) {
    return { kind: 'done', result: failure('resolve returned an unusable bridge url') }
  }
  const { name } = (bridge.profile ?? {}) as { name?: unknown }
  return { kind: 'done', result: { ok: true, bridgeUrl: bridge.url, profile: typeof name === 'string' ? name : profileHint } }
}

async function attemptOnce(endpoint: string, init: RequestInit, profileHint: string, deps: ResolveClientDeps): Promise<Attempt> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve('timeout')
    }, deps.timeoutMs)
  })
  try {
    const outcome = await Promise.race([deps.fetch(endpoint, { ...init, signal: controller.signal }), timeout])
    if (outcome === 'timeout') return { kind: 'transient', warning: 'resolve timed out' }
    return await interpret(outcome, profileHint)
  } catch {
    return { kind: 'transient', warning: 'resolve network error' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Ask the main bridge which loopback bridge serves a profile.
 *
 * Retries network errors, timeouts and 503, never client errors, then reports
 * a warning so the caller can fall back to the main bridge.
 *
 * @param input - main bridge URL, token (may be empty) and profile hint.
 * @param deps - fetch, storage and timing.
 * @returns the resolved bridge URL, or a warning.
 */
export async function resolveProfileBridge(
  input: { mainBridgeUrl: string; token: string; profileHint: string },
  deps: ResolveClientDeps,
): Promise<ResolveResult> {
  const endpoint = resolveEndpoint(input.mainBridgeUrl)
  if (endpoint === undefined) return failure('main bridge url cannot be resolved')
  const installId = await getOrCreateInstallId(deps).catch(() => undefined)
  if (installId === undefined) return failure('install id unavailable')
  const init: RequestInit = {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      ...(input.token === '' ? {} : { [TOKEN_HEADER]: input.token }),
    },
    body: JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      installId,
      profileHint: input.profileHint,
      extensionId: deps.extensionId,
      extensionVersion: deps.extensionVersion,
    }),
  }
  let warning = 'resolve failed'
  for (let attempt = 0; attempt <= RESOLVE_RETRIES; attempt += 1) {
    if (attempt > 0) await deps.sleep(RESOLVE_RETRY_DELAY_MS)
    const outcome = await attemptOnce(endpoint, init, input.profileHint, deps)
    if (outcome.kind === 'done') return outcome.result
    warning = outcome.warning
  }
  return failure(warning)
}

/**
 * Production wiring: global fetch, `chrome.storage.local`, runtime id/version.
 *
 * @returns deps bound to the live extension environment.
 */
export function defaultResolveClientDeps(): ResolveClientDeps {
  return {
    fetch: (input, init) => globalThis.fetch(input, init),
    storage: chrome.storage.local,
    randomUUID: () => crypto.randomUUID(),
    extensionId: chrome.runtime.id,
    extensionVersion: chrome.runtime.getManifest().version,
    timeoutMs: RESOLVE_TIMEOUT_MS,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }
}
