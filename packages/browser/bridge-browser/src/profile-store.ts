/**
 * Port assignment and atomic catalog persistence for browser profiles.
 *
 * Why a separate module: every profile gets its own loopback bridge port, and
 * resolve (outside `state.exclusive`) and openProfile can ask for ports at the
 * same time. `ProfileStore` serialises `assignPort` through one internal
 * Promise chain so two profiles never get the same port, and it writes the
 * catalog by re-reading the file, merging by profile name (unknown fields are
 * kept) and renaming a temp file over it. An inline catalog (env JSON) is
 * never written back.
 *
 * @module
 */

import { createServer } from 'node:net'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isValidProfileName, ProfileError, serializeCatalog, validateProfiles } from './profile-catalog.ts'
import type { BrowserProfile, Catalog } from './profile-catalog.ts'

export interface PortRange {
  readonly min: number
  readonly max: number
}

const DEFAULT_MIN_PORT = 61000
const DEFAULT_MAX_PORT = 64999
const MAX_TCP_PORT = 65535
const LISTEN_HOST = '127.0.0.1'
const JSON_INDENT = 2
const PORT_RANGE_PATTERN = /^(\d+)-(\d+)$/

export const DEFAULT_PORT_RANGE: PortRange = { min: DEFAULT_MIN_PORT, max: DEFAULT_MAX_PORT }
export const PORTS_ENV = 'DSH_BROWSER_PROFILE_PORTS'

export interface StoreDeps {
  readFile(path: string): string | undefined
  writeFile(path: string, body: string): void
  rename(from: string, to: string): void
  canBind(port: number): Promise<boolean>
  log(message: string): void
  pid: number
}

export function parsePortRange(env: NodeJS.ProcessEnv): PortRange {
  const value = env[PORTS_ENV]?.trim()
  if (value === undefined || value === '') return DEFAULT_PORT_RANGE
  const match = PORT_RANGE_PATTERN.exec(value)
  const min = Number(match?.[1])
  const max = Number(match?.[2])
  if (match === null || min < 1 || max > MAX_TCP_PORT || min > max) {
    throw new ProfileError('catalog-invalid', `${PORTS_ENV} must look like "61000-64999": ${value}`)
  }
  return { min, max }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class ProfileStore {
  readonly #catalog: Catalog
  readonly #deps: StoreDeps
  readonly #range: PortRange
  #portQueue: Promise<unknown> = Promise.resolve()

  constructor(catalog: Catalog, deps: StoreDeps, range: PortRange) {
    this.#catalog = catalog
    this.#deps = deps
    this.#range = range
  }

  list(): readonly BrowserProfile[] {
    return this.#catalog.profiles
  }

  get(name: string): BrowserProfile | undefined {
    return this.#catalog.profiles.find((profile) => profile.name === name)
  }

  defaultProfile(): BrowserProfile | undefined {
    return this.#catalog.profiles.find((profile) => profile.default === true) ?? this.#catalog.profiles[0]
  }

  assignPort(name: string): Promise<number> {
    const run = this.#portQueue.then(() => this.#assign(name))
    this.#portQueue = run.catch(() => undefined)
    return run
  }

  addProfile(profile: BrowserProfile): void {
    if (!isValidProfileName(profile.name)) throw new ProfileError('invalid-name', `invalid profile name: ${profile.name}`)
    if (this.get(profile.name) !== undefined) throw new ProfileError('exists', `profile already exists: ${profile.name}`)
    validateProfiles([...this.#catalog.profiles, profile])
    this.#catalog.profiles.push(profile)
    this.persist()
  }

  persist(): void {
    const source = this.#catalog.source
    if (source.kind !== 'file') return
    const existing = this.#deps.readFile(source.path)
    const body = existing === undefined
      ? serializeCatalog(this.#catalog.profiles)
      : JSON.stringify(this.#mergeWithDisk(existing, source.path), null, JSON_INDENT) + '\n'
    const tmpPath = `${source.path}.${this.#deps.pid}.tmp`
    this.#deps.writeFile(tmpPath, body)
    this.#deps.rename(tmpPath, source.path)
  }

  #mergeWithDisk(text: string, path: string): unknown {
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch (error) {
      throw new ProfileError('catalog-invalid', `catalog is not valid JSON: ${path}: ${(error as Error).message}`)
    }
    const top = isRecord(json) ? json : {}
    const onDisk: unknown[] = Array.isArray(json) ? json : Array.isArray(top.profiles) ? top.profiles : []
    const memory = new Map(this.#catalog.profiles.map((profile) => [profile.name, profile]))
    const result: unknown[] = onDisk.map((entry) => {
      const current = isRecord(entry) && typeof entry.name === 'string' ? memory.get(entry.name) : undefined
      if (current === undefined) return entry
      memory.delete(current.name)
      return { ...(entry as Record<string, unknown>), ...current }
    })
    result.push(...memory.values())
    return { ...top, profiles: result }
  }

  async #assign(name: string): Promise<number> {
    const profile = this.get(name)
    if (profile === undefined) throw new ProfileError('unknown-profile', `unknown browser profile: ${name}`)
    const taken = new Set(this.#catalog.profiles.filter((other) => other !== profile).map((other) => other.port))
    const previous = profile.port
    if (previous !== undefined && this.#inRange(previous) && !taken.has(previous) && (await this.#deps.canBind(previous))) {
      return previous
    }
    for (let port = this.#range.min; port <= this.#range.max; port += 1) {
      if (taken.has(port) || port === previous) continue
      if (await this.#deps.canBind(port)) {
        profile.port = port
        if (previous !== undefined) this.#deps.log(`[dsh-browser] profile ${name}: port ${previous} unavailable, reassigned to ${port}`)
        this.persist()
        return port
      }
    }
    throw new ProfileError('port-unavailable', `no free port in ${this.#range.min}-${this.#range.max} for profile ${name}`)
  }

  #inRange(port: number): boolean {
    return port >= this.#range.min && port <= this.#range.max
  }
}

function canBindLoopback(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer()
    server.once('error', () => resolvePromise(false))
    server.listen(port, LISTEN_HOST, () => {
      server.close(() => resolvePromise(true))
    })
  })
}

export function defaultStoreDeps(): StoreDeps {
  return {
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw new ProfileError('catalog-invalid', `cannot read ${path}: ${(error as Error).message}`)
      }
    },
    writeFile: (path, body) => {
      writeFileSync(path, body, 'utf8')
    },
    rename: (from, to) => {
      renameSync(from, to)
    },
    canBind: canBindLoopback,
    log: (message) => {
      console.warn(message)
    },
    pid: process.pid,
  }
}
