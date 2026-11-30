/**
 * Per-profile Chromium identity: the display name and avatar that Chromium
 * draws in the toolbar and in `chrome://profile-picker`.
 *
 * Why: every dsh profile is its own `--user-data-dir`, so Chromium sees one
 * anonymous "Your Chromium" profile with the generic avatar in each of them and
 * a user cannot tell the Bob window from the Alice window. The spike on
 * Chromium 156 proved that name and avatar survive restarts when written
 * before launch: a directory that has never run needs
 * `Default/Preferences` `profile.*`, a directory that has already run needs
 * `Local State` `profile.info_cache.<dir>` (and `Preferences`, kept consistent
 * the way Chromium does when the user renames through the UI). Theme color is
 * not applied reliably, so it is deliberately not touched. The avatar index
 * comes from a stable hash of the profile name so each profile keeps its icon.
 * Only keys that still hold the default name or avatar are replaced, and every
 * other key in the JSON is preserved, so a name or avatar the user changed
 * inside Chromium is never overwritten. The caller must make sure the browser
 * is not running, otherwise Chromium would overwrite the files on exit.
 *
 * @module
 */

import { join } from 'node:path'
import type { TemplateFs } from './profile-template.ts'

export type IdentityFs = Pick<TemplateFs, 'readFile' | 'writeFile'>

export interface Identity {
  name: string
  avatarIndex: number
}

const DEFAULT_PROFILE_DIRECTORY = 'Default'
const LOCAL_STATE_FILE = 'Local State'
const PREFERENCES_FILE = 'Default/Preferences'
const AVATAR_ICON_PREFIX = 'chrome://theme/IDR_PROFILE_AVATAR_'
/** Avatars 0-25 are distinct icons; 26 is the generic default and is never chosen. */
const AVATAR_COUNT = 26
const GENERIC_AVATAR_INDEX = 26
const FNV_OFFSET_BASIS = 2166136261
const FNV_PRIME = 16777619

type Json = Record<string, unknown>

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** FNV-1a over UTF-16 code units; stable across runs and platforms. */
function stableHash(text: string): number {
  let hash = FNV_OFFSET_BASIS
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), FNV_PRIME) >>> 0
  }
  return hash
}

export function identityFor(profileName: string): Identity {
  return { name: profileName, avatarIndex: stableHash(profileName) % AVATAR_COUNT }
}

function parseObject(text: string | undefined): Json | undefined {
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

function childRecord(parent: Json, key: string): Json | undefined {
  const value = parent[key]
  return isRecord(value) ? value : undefined
}

interface Wanted {
  name: boolean
  avatar: boolean
}

/** Which of name and avatar still hold Chromium's default and may be replaced. */
function wantedFrom(usingDefaultName: unknown, usingDefaultAvatar: unknown, avatarIndex: number | undefined, identity: Identity): Wanted {
  const avatarIsOurs = avatarIndex === undefined || avatarIndex === GENERIC_AVATAR_INDEX || avatarIndex === identity.avatarIndex
  return { name: usingDefaultName !== false, avatar: usingDefaultAvatar !== false && avatarIsOurs }
}

function avatarIndexOfIcon(icon: unknown): number | undefined {
  if (typeof icon !== 'string' || !icon.startsWith(AVATAR_ICON_PREFIX)) return undefined
  const index = Number(icon.slice(AVATAR_ICON_PREFIX.length))
  return Number.isInteger(index) ? index : undefined
}

function writeJson(fs: IdentityFs, path: string, body: Json): void {
  fs.writeFile(path, JSON.stringify(body, null, 2))
}

function applyToPreferencesProfile(profile: Json, identity: Identity, wanted: Wanted): void {
  if (wanted.name) Object.assign(profile, { name: identity.name, using_default_name: false })
  if (wanted.avatar) Object.assign(profile, { avatar_index: identity.avatarIndex, using_default_avatar: false })
}

function applyToInfoCache(entry: Json, identity: Identity, wanted: Wanted): void {
  if (wanted.name) Object.assign(entry, { name: identity.name, is_using_default_name: false })
  if (wanted.avatar) Object.assign(entry, { avatar_icon: `${AVATAR_ICON_PREFIX}${identity.avatarIndex}`, is_using_default_avatar: false })
}

function patchPreferences(userDataDir: string, profileName: string, identity: Identity, wanted: Wanted, fs: IdentityFs, log: (message: string) => void): void {
  const path = join(userDataDir, PREFERENCES_FILE)
  const prefs = parseObject(fs.readFile(path))
  if (prefs === undefined) {
    log(`[dsh-browser] profile ${profileName}: Preferences identity skipped, ${path} is missing or unreadable`)
    return
  }
  const profile = childRecord(prefs, 'profile') ?? {}
  applyToPreferencesProfile(profile, identity, wanted)
  prefs.profile = profile
  writeJson(fs, path, prefs)
}

/**
 * A new directory copied from the template: set the identity in
 * `Default/Preferences`. Chromium builds `Local State` from it on first run.
 */
export function applyNewProfileIdentity(userDataDir: string, profileName: string, fs: IdentityFs, log: (message: string) => void): void {
  patchPreferences(userDataDir, profileName, identityFor(profileName), { name: true, avatar: true }, fs, log)
}

function patchLocalState(
  userDataDir: string,
  profileName: string,
  directory: string,
  fs: IdentityFs,
  log: (message: string) => void,
): 'patched' | 'missing' | 'skipped' {
  const path = join(userDataDir, LOCAL_STATE_FILE)
  const text = fs.readFile(path)
  if (text === undefined) return 'missing'
  const state = parseObject(text)
  const entry = state === undefined ? undefined : childRecord(childRecord(state, 'profile') ?? {}, 'info_cache')?.[directory]
  if (state === undefined || !isRecord(entry)) {
    log(`[dsh-browser] profile ${profileName}: identity skipped, ${path} is unreadable or has no entry for ${directory}`)
    return 'skipped'
  }
  const identity = identityFor(profileName)
  const wanted = wantedFrom(entry.is_using_default_name, entry.is_using_default_avatar, avatarIndexOfIcon(entry.avatar_icon), identity)
  if (wanted.name || wanted.avatar) {
    applyToInfoCache(entry, identity, wanted)
    writeJson(fs, path, state)
    patchPreferences(userDataDir, profileName, identity, wanted, fs, log)
  }
  return 'patched'
}

function patchPreferencesOnly(userDataDir: string, profileName: string, fs: IdentityFs, log: (message: string) => void): void {
  const prefs = parseObject(fs.readFile(join(userDataDir, PREFERENCES_FILE)))
  const profile = prefs === undefined ? undefined : childRecord(prefs, 'profile')
  const identity = identityFor(profileName)
  const avatarIndex = typeof profile?.avatar_index === 'number' ? profile.avatar_index : undefined
  const wanted = wantedFrom(profile?.using_default_name, profile?.using_default_avatar, avatarIndex, identity)
  if (wanted.name || wanted.avatar) patchPreferences(userDataDir, profileName, identity, wanted, fs, log)
}

/**
 * Before launching a profile that is NOT running: give it its identity when it
 * still has the default name or avatar. Never throws, so identity can never
 * block a launch.
 */
export function patchIdentityBeforeLaunch(
  userDataDir: string,
  profileName: string,
  profileDirectory: string | undefined,
  fs: IdentityFs,
  log: (message: string) => void,
): void {
  try {
    const state = patchLocalState(userDataDir, profileName, profileDirectory ?? DEFAULT_PROFILE_DIRECTORY, fs, log)
    if (state === 'missing' && profileDirectory === undefined) patchPreferencesOnly(userDataDir, profileName, fs, log)
  } catch (error) {
    log(`[dsh-browser] profile ${profileName}: identity patch failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
