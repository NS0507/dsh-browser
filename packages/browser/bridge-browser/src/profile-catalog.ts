/**
 * Browser profile catalog: which named Chromium profiles the agent may open
 * and where that list comes from.
 *
 * Why a separate module: profiles are a fork addition, so the catalog is
 * loaded, validated and created here with every side effect behind
 * `CatalogDeps`. Nothing is read at plugin `apply`; `loadCatalog` runs only
 * when a profile tool or a resolve request first needs it.
 *
 * Sources, in order: env `DSH_BROWSER_PROFILES` (inline JSON or a file path),
 * `<dshHome>/browser-profiles.json` (legacy), then
 * `<dshHome>/browserprofile/browser-profiles.json`, which is created with
 * `wx` (never overwritten) holding a single `default` entry. Creating the
 * catalog never creates or copies a profile directory: profile directories
 * are built from the template when first needed. `_template` is a reserved
 * name and can never be a profile.
 *
 * @module
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

export type ProfileErrorCode =
  | 'invalid-name'
  | 'exists'
  | 'unknown-profile'
  | 'catalog-invalid'
  | 'template-invalid'
  | 'locked-external'
  | 'kill-refused'
  | 'port-unavailable'
  | 'launch-failed'
  | 'bridge-closed'

/** Error carrying a stable code the tools map to model-facing messages. */
export class ProfileError extends Error {
  readonly code: ProfileErrorCode
  constructor(code: ProfileErrorCode, message: string) {
    super(message)
    this.name = 'ProfileError'
    this.code = code
  }
}

export const PROFILE_NAME_PATTERN = /^[a-z0-9_-]{1,64}$/
export const PROFILES_ENV = 'DSH_BROWSER_PROFILES'
export const PROFILES_OFF = 'off'
export const PROFILE_ROOT_DIR = 'browserprofile'
export const LEGACY_CATALOG_FILE = 'browser-profiles.json'
/** Lives in `<dshHome>/browserprofile/`; same file name as the legacy one, different directory. */
export const CATALOG_FILE = 'browser-profiles.json'
export const DEFAULT_PROFILE_NAME = 'default'
/** Reserved: the blank template directory, never a usable profile name. */
export const TEMPLATE_DIR_NAME = '_template'

export interface BrowserProfile {
  name: string
  description: string
  userDataDir: string
  profileDirectory?: string
  useFor?: readonly string[]
  default?: boolean
  port?: number
}

export type CatalogSource = { kind: 'inline' } | { kind: 'file'; path: string }
export interface Catalog {
  profiles: BrowserProfile[]
  source: CatalogSource
}

export interface CatalogDeps {
  env: NodeJS.ProcessEnv
  dshHome: string
  readFile(path: string): string | undefined
  /** Flag `wx`; false when the file already exists. */
  createExclusive(path: string, body: string): boolean
  mkdirp(path: string): void
  warnOnce(message: string): void
}

export function profilesDisabled(env: NodeJS.ProcessEnv): boolean {
  return env[PROFILES_ENV]?.trim() === PROFILES_OFF
}

export function isValidProfileName(name: string): boolean {
  return PROFILE_NAME_PATTERN.test(name) && name !== TEMPLATE_DIR_NAME
}

export function profileDirFor(dshHome: string, name: string): string {
  if (!isValidProfileName(name)) throw new ProfileError('invalid-name', `invalid profile name: ${name}`)
  return join(dshHome, PROFILE_ROOT_DIR, name)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function parseUseFor(value: unknown): string[] | undefined {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value as string[]
  return undefined
}

/** Returns the profile, or the reason the entry is unusable. */
function parseEntry(raw: unknown): BrowserProfile | string {
  if (!isRecord(raw)) return 'entry is not an object'
  const { name, description, userDataDir, profileDirectory, useFor, port } = raw
  if (!nonEmptyString(name)) return 'missing name'
  if (name === TEMPLATE_DIR_NAME) return `reserved name ${TEMPLATE_DIR_NAME}`
  if (typeof description !== 'string') return `${name}: missing description`
  if (!nonEmptyString(userDataDir)) return `${name}: missing userDataDir`
  const parsedUseFor = useFor === undefined ? undefined : parseUseFor(useFor)
  if (useFor !== undefined && parsedUseFor === undefined) return `${name}: bad useFor`
  return {
    name,
    description,
    userDataDir,
    ...(nonEmptyString(profileDirectory) ? { profileDirectory } : {}),
    ...(parsedUseFor !== undefined ? { useFor: parsedUseFor } : {}),
    ...(raw.default === true ? { default: true } : {}),
    ...(typeof port === 'number' && Number.isInteger(port) ? { port } : {}),
  }
}

export function validateProfiles(list: readonly BrowserProfile[]): void {
  const names = new Set<string>()
  const dirs = new Set<string>()
  for (const profile of list) {
    if (!isValidProfileName(profile.name)) {
      throw new ProfileError('catalog-invalid', `invalid profile name: ${profile.name}`)
    }
    if (names.has(profile.name)) throw new ProfileError('catalog-invalid', `duplicate profile name: ${profile.name}`)
    names.add(profile.name)
    const dirKey = `${resolve(profile.userDataDir)}\0${profile.profileDirectory ?? ''}`
    if (dirs.has(dirKey)) {
      throw new ProfileError('catalog-invalid', `duplicate userDataDir/profileDirectory: ${profile.userDataDir}`)
    }
    dirs.add(dirKey)
  }
}

export function parseCatalog(text: string, source: CatalogSource, warnOnce: (message: string) => void): Catalog {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (error) {
    throw new ProfileError('catalog-invalid', `catalog is not valid JSON: ${(error as Error).message}`)
  }
  const entries = Array.isArray(json) ? json : isRecord(json) ? json.profiles : undefined
  if (!Array.isArray(entries)) throw new ProfileError('catalog-invalid', 'catalog must be an array or {profiles: []}')
  const profiles: BrowserProfile[] = []
  for (const raw of entries) {
    const parsed = parseEntry(raw)
    if (typeof parsed === 'string') warnOnce(`browser profile entry skipped: ${parsed}`)
    else profiles.push(parsed)
  }
  validateProfiles(profiles)
  return { profiles, source }
}

export function serializeCatalog(profiles: readonly BrowserProfile[]): string {
  return `${JSON.stringify({ profiles }, null, 2)}\n`
}

function readCatalogFile(path: string, deps: CatalogDeps): Catalog | undefined {
  const text = deps.readFile(path)
  return text === undefined ? undefined : parseCatalog(text, { kind: 'file', path }, deps.warnOnce)
}

function fromEnv(deps: CatalogDeps): Catalog | undefined {
  const value = deps.env[PROFILES_ENV]?.trim()
  if (value === undefined || value === '' || value === PROFILES_OFF) return undefined
  if (value.startsWith('[') || value.startsWith('{')) return parseCatalog(value, { kind: 'inline' }, deps.warnOnce)
  const catalog = readCatalogFile(value, deps)
  if (catalog === undefined) throw new ProfileError('catalog-invalid', `${PROFILES_ENV} file not found: ${value}`)
  return catalog
}

/** Creates the third catalog file with `wx`; only the catalog, never a profile directory. */
function createDefaultCatalog(path: string, deps: CatalogDeps): Catalog {
  const profiles: BrowserProfile[] = [
    {
      name: DEFAULT_PROFILE_NAME,
      description: 'Default browser profile',
      userDataDir: profileDirFor(deps.dshHome, DEFAULT_PROFILE_NAME),
      default: true,
    },
  ]
  deps.mkdirp(join(deps.dshHome, PROFILE_ROOT_DIR))
  if (!deps.createExclusive(path, serializeCatalog(profiles))) {
    const existing = readCatalogFile(path, deps)
    if (existing !== undefined) return existing
    throw new ProfileError('catalog-invalid', `cannot create catalog: ${path}`)
  }
  return { profiles, source: { kind: 'file', path } }
}

export function loadCatalog(deps: CatalogDeps = defaultCatalogDeps()): Catalog {
  const thirdPath = join(deps.dshHome, PROFILE_ROOT_DIR, CATALOG_FILE)
  return (
    fromEnv(deps) ??
    readCatalogFile(join(deps.dshHome, LEGACY_CATALOG_FILE), deps) ??
    readCatalogFile(thirdPath, deps) ??
    createDefaultCatalog(thirdPath, deps)
  )
}

export function defaultCatalogDeps(env: NodeJS.ProcessEnv = process.env): CatalogDeps {
  const warned = new Set<string>()
  return {
    env,
    dshHome: dshHomePath(),
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw new ProfileError('catalog-invalid', `cannot read ${path}: ${(error as Error).message}`)
      }
    },
    createExclusive: (path, body) => {
      try {
        writeFileSync(path, body, { flag: 'wx' })
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
        throw error
      }
    },
    mkdirp: (path) => {
      mkdirSync(path, { recursive: true })
    },
    warnOnce: (message) => {
      if (warned.has(message)) return
      warned.add(message)
      console.warn(`[dsh-browser] ${message}`)
    },
  }
}
