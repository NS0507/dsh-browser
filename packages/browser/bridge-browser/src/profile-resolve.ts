/**
 * `POST /ext/profile/resolve`: how a browser extension learns which profile
 * and which loopback bridge port it belongs to.
 *
 * Why: every profile has its own bridge listener, and an extension that was
 * loaded into a profile only knows a hint (the profile name baked into its
 * template). Resolve turns that hint into `{profile, bridge url}` and opens the
 * listener, but never spawns, kills or changes the active profile: launching is
 * the model's decision through `browser_launch`. Access control lives in
 * `deps.access` (origin, host, token), so a rejected caller gets a bare 401
 * without CORS headers and learns nothing. The body is read with a hard byte
 * limit and reading stops as soon as it is exceeded.
 *
 * @module
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { PROFILE_NAME_PATTERN, ProfileError } from './profile-catalog.ts'
import type { BrowserProfile } from './profile-catalog.ts'
import type { LockState } from './profile-lock.ts'
import type { ProfileRouter } from './profile-bridge.ts'
import type { ProfileStore } from './profile-store.ts'

export const RESOLVE_PATH = '/ext/profile/resolve'
export const RESOLVE_PROTOCOL_VERSION = 1
export const MAX_RESOLVE_BODY_BYTES = 4_096
export const MAX_BINDINGS = 256

const HTTP_OK = 200
const JSON_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' }
const INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const EXTENSION_ID = /^[a-p]{32}$/
const EXTENSION_VERSION = /^[0-9][0-9.]{0,31}$/
const REQUEST_KEYS = ['protocolVersion', 'installId', 'profileHint', 'extensionId', 'extensionVersion']

export interface ResolveRequest {
  protocolVersion: 1
  installId: string
  profileHint: string
  extensionId: string
  extensionVersion: string
}

export interface ResolvedProfile {
  id: string
  name: string
  userDataDir: string
  profileDirectory?: string
  description: string
  useFor?: readonly string[]
}

export interface ResolveResponse {
  protocolVersion: 1
  profile: ResolvedProfile
  bridge: { port: number; url: string }
  active: boolean
  launchedByDsh: boolean
}

export type ResolveErrorCode =
  | 'bad-request' | 'unauthorized' | 'unknown-profile' | 'locked-external' | 'port-unavailable' | 'method-not-allowed'

export const RESOLVE_STATUS: Readonly<Record<ResolveErrorCode, number>> = {
  'bad-request': 400,
  unauthorized: 401,
  'unknown-profile': 404,
  'locked-external': 409,
  'port-unavailable': 503,
  'method-not-allowed': 405,
}

export interface ResolveErrorBody {
  protocolVersion: 1
  error: { code: ResolveErrorCode; message: string }
}

export type AccessDecision = { ok: true; origin: string } | { ok: false; reason: 'bad-origin' | 'bad-host' | 'bad-token' }

export type ResolveOutcome =
  | { ok: true; response: ResolveResponse }
  | { ok: false; code: 'unknown-profile' | 'locked-external' | 'port-unavailable'; message: string }

export interface ResolveHandlerDeps {
  access(req: IncomingMessage): AccessDecision
  preflight(req: IncomingMessage, res: ServerResponse): void
  corsHeaders(origin: string): Record<string, string>
  resolve(request: ResolveRequest): Promise<ResolveOutcome>
}

export interface ResolveServiceDeps {
  store(): ProfileStore
  router: Pick<ProfileRouter, 'open' | 'get' | 'activeName'>
  lockOf(profile: BrowserProfile): LockState
  isOwnedByDsh(profile: BrowserProfile): boolean
  profileId(profile: BrowserProfile): string
  bindings: Map<string, string>
}

export type BodyResult = { ok: true; value: unknown } | { ok: false; reason: 'too-large' | 'invalid-json' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value)
}

/** Strict schema check: exact key set, every field validated. */
export function parseResolveRequest(value: unknown): ResolveRequest | undefined {
  if (!isRecord(value)) return undefined
  const keys = Object.keys(value)
  if (keys.length !== REQUEST_KEYS.length || !keys.every((key) => REQUEST_KEYS.includes(key))) return undefined
  if (value.protocolVersion !== RESOLVE_PROTOCOL_VERSION) return undefined
  const { installId, profileHint, extensionId, extensionVersion } = value
  const valid = matches(installId, INSTALL_ID) && matches(profileHint, PROFILE_NAME_PATTERN)
    && matches(extensionId, EXTENSION_ID) && matches(extensionVersion, EXTENSION_VERSION)
  if (!valid) return undefined
  return { protocolVersion: RESOLVE_PROTOCOL_VERSION, installId, profileHint, extensionId, extensionVersion }
}

/** Reads a JSON body; stops (pauses the stream) as soon as `limit` bytes are exceeded. */
export function readJsonBody(req: IncomingMessage, limit: number): Promise<BodyResult> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = []
    let size = 0
    const finish = (result: BodyResult): void => {
      req.removeAllListeners('data')
      resolvePromise(result)
    }
    const onData = (chunk: Buffer | string): void => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += buffer.length
      if (size > limit) {
        req.pause()
        finish({ ok: false, reason: 'too-large' })
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => {
      try {
        finish({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown })
      } catch {
        finish({ ok: false, reason: 'invalid-json' })
      }
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', () => finish({ ok: false, reason: 'invalid-json' }))
    req.on('close', () => finish({ ok: false, reason: 'invalid-json' }))
  })
}

function bindInstall(installId: string, name: string, bindings: Map<string, string>): void {
  bindings.delete(installId)
  bindings.set(installId, name)
  const oldest = bindings.keys().next().value
  if (bindings.size > MAX_BINDINGS && oldest !== undefined) bindings.delete(oldest)
}

function describeProfile(profile: BrowserProfile, id: string): ResolvedProfile {
  return {
    id,
    name: profile.name,
    userDataDir: profile.userDataDir,
    ...(profile.profileDirectory === undefined ? {} : { profileDirectory: profile.profileDirectory }),
    description: profile.description,
    ...(profile.useFor === undefined ? {} : { useFor: [...profile.useFor] }),
  }
}

async function openBridge(name: string, deps: ResolveServiceDeps): Promise<number | ProfileError> {
  try {
    // a profile that already has a listener keeps its port: re-assigning would see the port as busy and move it
    const live = deps.router.get(name)
    if (live !== undefined) return live.port
    return (await deps.router.open(name, await deps.store().assignPort(name))).port
  } catch (error) {
    if (error instanceof ProfileError && error.code === 'port-unavailable') return error
    throw error
  }
}

/** Opens the profile's listener and binds the install; never spawns, kills or switches the active profile. */
export async function resolveProfileFor(request: ResolveRequest, deps: ResolveServiceDeps): Promise<ResolveOutcome> {
  const profile = deps.store().get(request.profileHint)
  if (profile === undefined) {
    return { ok: false, code: 'unknown-profile', message: `unknown browser profile: ${request.profileHint}` }
  }
  const owned = deps.isOwnedByDsh(profile)
  if (deps.lockOf(profile).kind === 'alive' && !owned) {
    return { ok: false, code: 'locked-external', message: `profile "${profile.name}" is open in a browser that dsh did not start` }
  }
  const opened = await openBridge(profile.name, deps)
  if (opened instanceof ProfileError) return { ok: false, code: 'port-unavailable', message: opened.message }
  bindInstall(request.installId, profile.name, deps.bindings)
  return {
    ok: true,
    response: {
      protocolVersion: RESOLVE_PROTOCOL_VERSION,
      profile: describeProfile(profile, deps.profileId(profile)),
      bridge: { port: opened, url: `ws://127.0.0.1:${opened}/ext/bridge` },
      active: deps.router.activeName() === profile.name,
      launchedByDsh: owned,
    },
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...JSON_HEADERS, ...extra })
  res.end(JSON.stringify(body))
}

function sendError(res: ServerResponse, code: ResolveErrorCode, message: string, extra: Record<string, string> = {}): void {
  const body: ResolveErrorBody = { protocolVersion: RESOLVE_PROTOCOL_VERSION, error: { code, message } }
  sendJson(res, RESOLVE_STATUS[code], body, extra)
}

async function resolveSafely(request: ResolveRequest, deps: ResolveHandlerDeps): Promise<ResolveOutcome> {
  try {
    return await deps.resolve(request)
  } catch (error) {
    return { ok: false, code: 'port-unavailable', message: `resolve failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export function createResolveHandler(deps: ResolveHandlerDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method === 'OPTIONS') return deps.preflight(req, res)
    if (req.method !== 'POST') return sendError(res, 'method-not-allowed', 'use POST', { allow: 'POST, OPTIONS' })
    const access = deps.access(req)
    if (!access.ok) return sendError(res, 'unauthorized', 'request refused')
    const cors = deps.corsHeaders(access.origin)
    const body = await readJsonBody(req, MAX_RESOLVE_BODY_BYTES)
    if (!body.ok) return sendError(res, 'bad-request', `invalid body: ${body.reason}`, { ...cors, connection: 'close' })
    const request = parseResolveRequest(body.value)
    if (request === undefined) return sendError(res, 'bad-request', 'request does not match the resolve schema', cors)
    if (access.origin !== `chrome-extension://${request.extensionId}`) return sendError(res, 'unauthorized', 'extensionId does not match the request origin')
    const outcome = await resolveSafely(request, deps)
    if (!outcome.ok) return sendError(res, outcome.code, outcome.message, cors)
    sendJson(res, HTTP_OK, outcome.response, cors)
  }
}
