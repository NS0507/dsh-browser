/**
 * One loopback bridge listener per browser profile, plus the router that sends
 * tool calls to the active one.
 *
 * Why: each profile runs its own Chromium with its own extension, so each needs
 * a distinct `ws://127.0.0.1:<port>/ext/bridge` that the main webServer cannot
 * serve. The listener answers only the bridge upgrade for a loopback Host
 * (DNS rebinding and proxies get 403) and the router keeps every profile
 * connected while only one is "active" for tool calls. Closing the active
 * profile deliberately does NOT fall back to the main bridge: the model must
 * see `bridge-closed` naming the profile instead of silently driving another
 * browser.
 *
 * @module
 */

import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { ProfileError } from './profile-catalog.ts'
import { isBeaconHost } from './discovery-beacon.ts'
import { BRIDGE_PATH } from './protocol.ts'
import { BridgeToolError } from './server.ts'
import type { BridgeServer } from './server.ts'

export const LISTEN_HOST = '127.0.0.1'
const HTTP_FORBIDDEN = 403
const HTTP_NOT_FOUND = 404
const PLAIN_TEXT = { 'content-type': 'text/plain; charset=utf-8' }

export interface BridgeLike {
  hasConnection(): boolean
  devToolsSupported(): boolean
  requestTool: BridgeServer['requestTool']
}

export interface ListenerHandle {
  readonly port: number
  close(): Promise<void>
}

export type RequestListener = (req: IncomingMessage, res: ServerResponse) => void
export type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void

export interface ListenerDeps {
  listen(port: number, host: typeof LISTEN_HOST, onRequest: RequestListener, onUpgrade: UpgradeListener): Promise<ListenerHandle>
}

export interface ProfileBridge {
  readonly name: string
  readonly port: number
  readonly server: BridgeServer
}

export interface ProfileRouterDeps {
  listener: ListenerDeps
  makeServer(profile: string): BridgeServer
  onActiveChange(): void
}

interface OpenEntry {
  readonly bridge: ProfileBridge
  readonly handle: ListenerHandle
}

/** Answer plain HTTP on a profile listener: wrong Host is 403, everything else 404. */
export function answerProfileRequest(req: IncomingMessage, res: ServerResponse, port: number): void {
  const status = isBeaconHost(req.headers.host, port) ? HTTP_NOT_FOUND : HTTP_FORBIDDEN
  res.writeHead(status, PLAIN_TEXT)
  res.end(status === HTTP_FORBIDDEN ? 'forbidden' : 'not found')
}

function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.end(`HTTP/1.1 ${String(status)} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

function pathnameOf(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').pathname
  } catch {
    return undefined
  }
}

/** Hand a bridge upgrade to the profile's server, but only for a loopback Host and the bridge path. */
export function answerProfileUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  port: number,
  server: BridgeServer,
): void {
  if (!isBeaconHost(req.headers.host, port)) return refuseUpgrade(socket, HTTP_FORBIDDEN, 'Forbidden')
  if (pathnameOf(req.url) !== BRIDGE_PATH) return refuseUpgrade(socket, HTTP_NOT_FOUND, 'Not Found')
  server.handleUpgrade(req, socket, head)
}

export class ProfileRouter implements BridgeLike {
  private readonly opened = new Map<string, OpenEntry>()
  private readonly pending = new Map<string, Promise<ProfileBridge>>()
  private readonly tails = new Map<string, Promise<unknown>>()
  private active: string | undefined

  constructor(
    private readonly main: BridgeServer,
    private readonly deps: ProfileRouterDeps,
  ) {}

  open(profile: string, port: number): Promise<ProfileBridge> {
    const existing = this.opened.get(profile)
    if (existing !== undefined && existing.bridge.port === port) return Promise.resolve(existing.bridge)
    const key = `${profile}:${String(port)}`
    const inFlight = this.pending.get(key)
    if (inFlight !== undefined) return inFlight
    // binds of one profile run one at a time so a later open replaces, never leaks, an earlier listener
    const previous = this.tails.get(profile) ?? Promise.resolve()
    const started = previous.catch(() => undefined).then(() => this.bind(profile, port))
    const settled = started.finally(() => {
      this.pending.delete(key)
      if (this.tails.get(profile) === settled) this.tails.delete(profile)
    })
    this.pending.set(key, settled)
    this.tails.set(profile, settled)
    return settled
  }

  private async bind(profile: string, port: number): Promise<ProfileBridge> {
    await this.closeProfile(profile)
    const server = this.deps.makeServer(profile)
    let handle: ListenerHandle
    try {
      const onRequest: RequestListener = (req, res) => { answerProfileRequest(req, res, port) }
      const onUpgrade: UpgradeListener = (req, socket, head) => { answerProfileUpgrade(req, socket, head, port, server) }
      handle = await this.deps.listener.listen(port, LISTEN_HOST, onRequest, onUpgrade)
    } catch (error) {
      await server.close()
      const reason = error instanceof Error ? error.message : String(error)
      throw new ProfileError('port-unavailable', `cannot bind ${LISTEN_HOST}:${String(port)} for profile "${profile}": ${reason}`)
    }
    const bridge: ProfileBridge = { name: profile, port: handle.port, server }
    this.opened.set(profile, { bridge, handle })
    return bridge
  }

  get(profile: string): ProfileBridge | undefined {
    return this.opened.get(profile)?.bridge
  }

  list(): readonly ProfileBridge[] {
    return [...this.opened.values()].map((entry) => entry.bridge)
  }

  setActive(profile: string | undefined): void {
    if (this.active === profile) return
    this.active = profile
    this.deps.onActiveChange()
  }

  activeName(): string | undefined {
    return this.active
  }

  anyConnection(): boolean {
    return this.main.hasConnection() || this.list().some((entry) => entry.server.hasConnection())
  }

  hasConnection(): boolean {
    return this.target().hasConnection()
  }

  devToolsSupported(): boolean {
    return this.target().devToolsSupported()
  }

  requestTool(...args: Parameters<BridgeServer['requestTool']>): Promise<unknown> {
    const target = this.target()
    if (!target.hasConnection() && this.active !== undefined) throw this.notConnected(this.active)
    return target.requestTool(...args)
  }

  async closeProfile(profile: string): Promise<void> {
    const entry = this.opened.get(profile)
    if (entry === undefined) return
    this.opened.delete(profile)
    try {
      await entry.handle.close()
    } finally {
      await entry.bridge.server.close()
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.opened.keys()].map((name) => this.closeProfile(name)))
    this.setActive(undefined)
  }

  /** Active profile's server, main when none is active, a never-connected stub when the active one is closed. */
  private target(): BridgeLike {
    if (this.active === undefined) return this.main
    const server = this.opened.get(this.active)?.bridge.server
    if (server !== undefined) return server
    const name = this.active
    return {
      hasConnection: () => false,
      devToolsSupported: () => false,
      requestTool: () => { throw this.notConnected(name) },
    }
  }

  private notConnected(profile: string): BridgeToolError {
    return new BridgeToolError('bridge-closed', `browser profile "${profile}" is not connected; call browser_launch {profile:"${profile}"}`)
  }
}

/** Real loopback HTTP listener; resolves once bound, rejects on bind errors such as EADDRINUSE. */
export function defaultListenerDeps(): ListenerDeps {
  return {
    listen: (port, _host, onRequest, onUpgrade) => new Promise<ListenerHandle>((resolve, reject) => {
      const http = createServer(onRequest)
      http.on('upgrade', onUpgrade)
      http.once('error', reject)
      http.listen(port, LISTEN_HOST, () => {
        http.off('error', reject)
        const address = http.address()
        const bound = typeof address === 'object' && address !== null ? address.port : port
        const close = (): Promise<void> => new Promise<void>((done) => {
          http.close(() => { done() })
          http.closeAllConnections()
        })
        resolve({ port: bound, close })
      })
    }),
  }
}
