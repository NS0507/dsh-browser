/**
 * Origin, Host and token rules for the two endpoints a browser extension may
 * call on the main webServer: `POST /ext/profile/resolve` and the
 * `/ext/bridge` upgrade.
 *
 * Why: a harness with a trust fence refuses every `chrome-extension://` Origin,
 * and a browser enforces CORS for page contexts, so both need an allowlist that
 * names exactly one origin per installed extension and exactly two paths.
 * Resolve may skip the token only for a direct loopback caller (loopback remote
 * address, loopback Host, no forwarding header): behind a same-machine reverse
 * proxy the remote is always loopback and the Origin can be forged, so a domain
 * Host or any forwarding header always needs the token. `/ext/bridge` is
 * stricter: it is only admitted anonymously for a direct loopback caller,
 * because its real authentication is the `hello` frame, which waives the token
 * for loopback + extension Origin. Trusted hosts never waive a token.
 *
 * @module
 */

import { realpathSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { extensionIdFromPath, launchSettingsFromEnv } from './launch-tool.ts'
import type { AccessDecision } from './profile-resolve.ts'
import { isLoopbackAddress } from './server.ts'
import { verifyToken } from './token.ts'

export const EXT_CORS_PATHS: ReadonlySet<string> = new Set(['/ext/bridge', '/ext/profile/resolve'])
export const TOKEN_HEADER = 'x-dsh-bridge-token'
export const EXTENSION_IDS_ENV = 'DSH_BROWSER_EXTENSION_IDS'
export const TRUSTED_HOSTS_ENV = 'DSH_BROWSER_TRUSTED_HOSTS'
export const PREFLIGHT_MAX_AGE_S = 600
export const FORWARDING_HEADERS: readonly string[] = [
  'forwarded', 'via', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip',
]

const BRIDGE_PATH_NAME = '/ext/bridge'
const HTTP_NO_CONTENT = 204
const HTTP_UNAUTHORIZED = 401
const ORIGIN_PREFIX = 'chrome-extension://'
const EXTENSION_ID = /^[a-p]{32}$/
const HOST_SHAPE = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:[0-9]{1,5})?$/
const LOOPBACK_NAMES: readonly string[] = ['127.0.0.1', 'localhost', '[::1]']

export interface ExtOriginPolicy {
  readonly allowedOrigins: ReadonlySet<string>
  readonly trustedHosts: readonly string[]
  readonly bindHost: string | undefined
}

export interface ExtCorsDeps { env: NodeJS.ProcessEnv; extensionDir(): string; realpath(path: string): string }

export interface ExtRequestFacts {
  headers: Readonly<Record<string, string | readonly string[] | undefined>>
  method?: string | undefined
  url: URL
  transport: 'http' | 'upgrade'
}

export type ExtAuthRule = (request: ExtRequestFacts) => 'anonymous' | 'required'

interface AuthorizeHost {
  on(
    name: 'webserver/authorize',
    listener: (request: ExtRequestFacts, policy: string) => { kind: 'allow' } | undefined,
    options: { prepend: true },
  ): () => void
}

function headerValue(headers: ExtRequestFacts['headers'], name: string): string | undefined {
  const value = headers[name]
  if (typeof value === 'string') return value
  return value?.length === 1 ? value[0] : undefined
}

function hostnameOf(host: string | undefined): string | undefined {
  const match = host === undefined ? null : HOST_SHAPE.exec(host.toLowerCase())
  return match?.[1]
}

function splitList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter((item) => item !== '')
}

export function extOriginPolicy(deps: ExtCorsDeps, bindHost: string | undefined): ExtOriginPolicy {
  const dir = deps.extensionDir()
  let absolute = dir
  try { absolute = deps.realpath(dir) } catch { /* keep as given */ }
  const ids = [extensionIdFromPath(absolute), ...splitList(deps.env[EXTENSION_IDS_ENV]).filter((id) => EXTENSION_ID.test(id))]
  return {
    allowedOrigins: new Set(ids.map((id) => `${ORIGIN_PREFIX}${id}`)),
    trustedHosts: splitList(deps.env[TRUSTED_HOSTS_ENV]).map((host) => host.toLowerCase()),
    bindHost: bindHost?.toLowerCase(),
  }
}

export function allowedOrigin(origin: string | undefined, policy: ExtOriginPolicy): string | undefined {
  return origin !== undefined && policy.allowedOrigins.has(origin) ? origin : undefined
}

export function isLoopbackHostHeader(host: string | undefined): boolean {
  const name = hostnameOf(host)
  return name !== undefined && LOOPBACK_NAMES.includes(name)
}

export function isAllowedHost(host: string | undefined, policy: ExtOriginPolicy): boolean {
  const name = hostnameOf(host)
  if (host === undefined || name === undefined) return false
  if (isLoopbackHostHeader(host) || policy.trustedHosts.includes(host.toLowerCase())) return true
  return policy.bindHost !== undefined && (policy.bindHost === host.toLowerCase() || policy.bindHost === name)
}

export function hasForwardingHeader(headers: ExtRequestFacts['headers']): boolean {
  return FORWARDING_HEADERS.some((name) => headers[name] !== undefined)
}

export function isDirectLoopback(headers: ExtRequestFacts['headers']): boolean {
  return isLoopbackHostHeader(headerValue(headers, 'host')) && !hasForwardingHeader(headers)
}

export function isExtensionRequest(request: ExtRequestFacts, policy: ExtOriginPolicy): boolean {
  const path = request.url.pathname
  if (!EXT_CORS_PATHS.has(path)) return false
  if (allowedOrigin(headerValue(request.headers, 'origin'), policy) === undefined) return false
  if (path === BRIDGE_PATH_NAME) {
    return request.transport === 'upgrade' && request.method === 'GET' && isDirectLoopback(request.headers)
  }
  const methodOk = request.method === 'POST' || request.method === 'OPTIONS'
  return request.transport === 'http' && methodOk && isAllowedHost(headerValue(request.headers, 'host'), policy)
}

export function extAuthRule(policy: () => ExtOriginPolicy): ExtAuthRule {
  return (request) => (isExtensionRequest(request, policy()) ? 'anonymous' : 'required')
}

export function corsHeaders(origin: string): Record<string, string> {
  return { 'access-control-allow-origin': origin, vary: 'Origin' }
}

export function preflightHeaders(origin: string): Record<string, string> {
  return {
    ...corsHeaders(origin),
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': `content-type, ${TOKEN_HEADER}`,
    'access-control-max-age': String(PREFLIGHT_MAX_AGE_S),
  }
}

export function checkResolveAccess(req: IncomingMessage, policy: ExtOriginPolicy, token: string): AccessDecision {
  const origin = allowedOrigin(headerValue(req.headers, 'origin'), policy)
  if (origin === undefined) return { ok: false, reason: 'bad-origin' }
  if (!isAllowedHost(headerValue(req.headers, 'host'), policy)) return { ok: false, reason: 'bad-host' }
  if (isLoopbackAddress(req.socket.remoteAddress) && isDirectLoopback(req.headers)) return { ok: true, origin }
  const presented = headerValue(req.headers, TOKEN_HEADER)
  return presented !== undefined && verifyToken(token, presented) ? { ok: true, origin } : { ok: false, reason: 'bad-token' }
}

export function answerPreflight(req: IncomingMessage, res: ServerResponse, policy: ExtOriginPolicy): void {
  const origin = allowedOrigin(headerValue(req.headers, 'origin'), policy)
  if (origin === undefined) {
    res.writeHead(HTTP_UNAUTHORIZED, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('unauthorized')
    return
  }
  res.writeHead(HTTP_NO_CONTENT, preflightHeaders(origin))
  res.end()
}

export function registerExtAuthorize(ctx: Context, policy: () => ExtOriginPolicy): () => void {
  const host = ctx as unknown as AuthorizeHost
  return host.on('webserver/authorize', (request) => (isExtensionRequest(request, policy()) ? { kind: 'allow' } : undefined), { prepend: true })
}

export function defaultExtCorsDeps(): ExtCorsDeps {
  return {
    env: process.env,
    extensionDir: () => launchSettingsFromEnv(process.env).extensionDir,
    realpath: (path) => realpathSync(path),
  }
}
