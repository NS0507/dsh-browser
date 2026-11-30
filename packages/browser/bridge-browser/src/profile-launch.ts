/**
 * Pure parts of opening a browser profile: which profile to open, the argv for
 * each launch phase, the state that tells "dsh started this browser" apart
 * from "someone else holds this profile", closing every owned browser, and
 * creating a profile directory without launching it.
 *
 * Why a separate module from `launch-tool.ts`: that file is upstream code for a
 * single browser. Profiles add a catalog, per-profile ports and a template, so
 * the new logic lives here and only reuses `startArgs` and `panelUrl`. A new
 * profile directory is only ever copied from the blank template through
 * `materializeProfile`, never from another profile, so cookies and history of
 * an existing profile cannot leak into a new one. `pending` is filled before
 * the first spawn so a resolve request that arrives mid-launch is not
 * mistaken for a foreign browser.
 *
 * @module
 */

import { isAbsolute, relative, resolve, sep } from 'node:path'
import { startArgs, panelUrl } from './launch-tool.ts'
import type { LaunchDeps, LaunchSettings, SpawnedProcess } from './launch-tool.ts'
import { DEFAULT_PROFILE_NAME, isValidProfileName, ProfileError, profileDirFor } from './profile-catalog.ts'
import type { BrowserProfile } from './profile-catalog.ts'
import type { ProfileRouter } from './profile-bridge.ts'
import { KILL_GRACE_MS, KILL_POLL_MS, readSingletonLock, terminateExternal } from './profile-lock.ts'
import type { LockDeps } from './profile-lock.ts'
import type { ProfileStore } from './profile-store.ts'
import { applyNewProfileIdentity, patchIdentityBeforeLaunch } from './profile-identity.ts' // Fork addition: browser profiles
import { materializeProfile, templateDirFor } from './profile-template.ts'
import type { TemplateFs } from './profile-template.ts'

export const POLL_MS = 500
export const DEFAULT_PROFILE_CONNECT_TIMEOUT_MS = 30_000

export interface ProfileLaunchDeps {
  launch: Omit<LaunchDeps, 'isConnected'>
  lock: LockDeps
  template: TemplateFs
  realpath(path: string): string
  exists(path: string): boolean
  log(message: string): void
}

export interface OwnedBrowser {
  readonly profile: string
  readonly process: SpawnedProcess
}

export interface ProfileLaunchState {
  exclusive<T>(fn: () => Promise<T>): Promise<T>
  readonly owned: Map<string, OwnedBrowser>
  readonly pending: Set<string>
}

export type KillPolicy =
  | { allowed: true; source: 'sandbox-policy' | 'env' }
  | { allowed: false; source: 'sandbox-policy' | 'env'; reason: string }

export type OpenOutcome = 'already-connected' | 'switched' | 'launched'

export interface OpenResult {
  outcome: OpenOutcome
  profile: string
  text: string
}

export interface OpenContext {
  store: ProfileStore
  router: ProfileRouter
  state: ProfileLaunchState
  deps: ProfileLaunchDeps
  settings: LaunchSettings
  dshHome: string
  killPolicy: KillPolicy
  signal: AbortSignal
  timeoutMs: number
}

export function createProfileLaunchState(): ProfileLaunchState {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    exclusive: (fn) => {
      const run = tail.then(fn)
      tail = run.catch(() => undefined)
      return run
    },
    owned: new Map(),
    pending: new Set(),
  }
}

export function isOwnedByDsh(state: ProfileLaunchState, realUserDataDir: string): boolean {
  return state.pending.has(realUserDataDir) || state.owned.has(realUserDataDir)
}

export function chooseProfileName(
  requested: string | undefined,
  store: ProfileStore,
  activeName: string | undefined,
): { name: string; create: boolean } {
  if (requested !== undefined) return { name: requested, create: false }
  if (activeName !== undefined && store.get(activeName) !== undefined) return { name: activeName, create: false }
  const fallback = store.defaultProfile()
  return fallback === undefined ? { name: DEFAULT_PROFILE_NAME, create: true } : { name: fallback.name, create: false }
}

function profileDirectoryArgs(profile: BrowserProfile): string[] {
  return profile.profileDirectory === undefined ? [] : [`--profile-directory=${profile.profileDirectory}`]
}

/** WM_CLASS per profile so the taskbar shows one entry per profile (spike: `--class` sets the class, the singleton is unaffected). */
function windowClassArg(profile: BrowserProfile): string {
  return `--class=dsh-${profile.name}`
}

export function profileStartArgs(profile: BrowserProfile, settings: LaunchSettings): string[] {
  const base = startArgs({ ...settings, profile: profile.userDataDir })
  return [...base.slice(0, -1), ...profileDirectoryArgs(profile), windowClassArg(profile), ...base.slice(-1)] // Fork addition: browser profiles
}

export function profilePanelArgs(profile: BrowserProfile, settings: LaunchSettings): string[] {
  return [
    `--user-data-dir=${profile.userDataDir}`,
    ...profileDirectoryArgs(profile),
    windowClassArg(profile), // Fork addition: browser profiles
    `${panelUrl(settings.extensionDir)}?profile=${encodeURIComponent(profile.name)}`,
  ]
}

function signalOwned(owned: OwnedBrowser, signal: NodeJS.Signals, deps: ProfileLaunchDeps): void {
  try {
    owned.process.kill(signal)
  } catch (error) {
    deps.log(`[dsh-browser] ${signal} to profile ${owned.profile} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function terminateOwned(owned: OwnedBrowser, deps: ProfileLaunchDeps): Promise<void> {
  const signal = new AbortController().signal
  signalOwned(owned, 'SIGTERM', deps)
  for (let waited = 0; waited < KILL_GRACE_MS && owned.process.alive(); waited += KILL_POLL_MS) {
    await deps.launch.sleep(KILL_POLL_MS, signal)
  }
  if (owned.process.alive()) signalOwned(owned, 'SIGKILL', deps)
  deps.log(`[dsh-browser] closed browser for profile ${owned.profile}`)
}

export async function closeAllProfiles(state: ProfileLaunchState, deps: ProfileLaunchDeps): Promise<number> {
  const browsers = [...state.owned.values()]
  state.owned.clear()
  await Promise.all(browsers.map((owned) => terminateOwned(owned, deps)))
  return browsers.length
}

/** Fork addition: close only the dsh-owned browser keyed by `key`; false when dsh does not own one. */
export async function closeOneProfile(state: ProfileLaunchState, key: string, deps: ProfileLaunchDeps): Promise<boolean> {
  const owned = state.owned.get(key)
  if (owned === undefined) return false
  state.owned.delete(key)
  await terminateOwned(owned, deps)
  return true
}

export async function createProfileFromTemplate(
  input: { name: string; description: string; useFor?: readonly string[] },
  ctx: Pick<OpenContext, 'store' | 'deps' | 'settings' | 'dshHome'>,
): Promise<{ port: number }> {
  if (!isValidProfileName(input.name)) throw new ProfileError('invalid-name', `invalid profile name: ${input.name}`)
  if (ctx.store.get(input.name) !== undefined) throw new ProfileError('exists', `profile already exists: ${input.name}`)
  const userDataDir = profileDirFor(ctx.dshHome, input.name)
  materializeProfile(ctx.dshHome, userDataDir, ctx.settings.extensionDir, ctx.deps.template)
  applyNewProfileIdentity(userDataDir, input.name, ctx.deps.template, ctx.deps.log) // Fork addition: browser profiles
  ctx.store.addProfile({
    name: input.name,
    description: input.description,
    userDataDir,
    ...(input.useFor === undefined ? {} : { useFor: input.useFor }),
  })
  return { port: await ctx.store.assignPort(input.name) }
}

const KILL_EXTERNAL_ENV = 'DSH_BROWSER_KILL_EXTERNAL'

function realKeyOf(profile: BrowserProfile, ctx: OpenContext): string {
  return ctx.deps.exists(profile.userDataDir) ? ctx.deps.realpath(profile.userDataDir) : profile.userDataDir
}

function isInsideDir(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function prepareProfileDir(profile: BrowserProfile, ctx: OpenContext): void {
  const templateDir = templateDirFor(ctx.dshHome)
  const exists = ctx.deps.exists(profile.userDataDir)
  if (isInsideDir(templateDir, profile.userDataDir) || (exists && isInsideDir(templateDir, ctx.deps.realpath(profile.userDataDir)))) {
    throw new ProfileError('template-invalid', `refusing to launch the template directory: ${profile.userDataDir}`)
  }
  if (!exists) {
    materializeProfile(ctx.dshHome, profile.userDataDir, ctx.settings.extensionDir, ctx.deps.template)
    applyNewProfileIdentity(profile.userDataDir, profile.name, ctx.deps.template, ctx.deps.log) // Fork addition: browser profiles
  }
}

/** Patch the default name/avatar only when no browser holds the profile, else Chromium overwrites the files on exit. */
function applyIdentityIfIdle(profile: BrowserProfile, ctx: OpenContext): void {
  if (readSingletonLock(profile.userDataDir, ctx.deps.lock).kind === 'alive' || isOwnedByDsh(ctx.state, realKeyOf(profile, ctx))) return
  patchIdentityBeforeLaunch(profile.userDataDir, profile.name, profile.profileDirectory, ctx.deps.template, ctx.deps.log)
}

async function clearExternalLock(profile: BrowserProfile, ctx: OpenContext): Promise<void> {
  const lock = readSingletonLock(profile.userDataDir, ctx.deps.lock)
  if (lock.kind !== 'alive' || isOwnedByDsh(ctx.state, realKeyOf(profile, ctx))) return
  if (!ctx.killPolicy.allowed) {
    throw new ProfileError(
      'locked-external',
      `Profile "${profile.name}" (${profile.userDataDir}) is held by a browser dsh did not start (pid ${lock.pid}). `
        + `Close it yourself, or allow dsh to close it by running with full permission or ${KILL_EXTERNAL_ENV}=1 (${ctx.killPolicy.reason}).`,
    )
  }
  await terminateExternal(profile.userDataDir, lock.pid, ctx.deps.lock)
}

async function spawnAndWait(profile: BrowserProfile, ctx: OpenContext, key: string): Promise<SpawnedProcess> {
  const { launch, log } = ctx.deps
  const bin = launch.findBinary(ctx.settings.browserBin)
  if (bin === undefined) throw new ProfileError('launch-failed', 'No Chromium-family browser found on PATH. Install Chromium/Chrome or set DSH_BROWSER_BIN.')
  if (!launch.extensionExists(ctx.settings.extensionDir)) {
    throw new ProfileError('launch-failed', `The dsh browser extension is not installed at ${ctx.settings.extensionDir} (no manifest.json).`)
  }
  ctx.state.pending.add(key)
  const child = launch.spawn(bin, profileStartArgs(profile, ctx.settings))
  ctx.state.owned.set(key, { profile: profile.name, process: child })
  ctx.state.pending.delete(key)
  await launch.sleep(launch.settleMs, ctx.signal)
  if (!child.alive()) ctx.state.owned.delete(key)
  launch.spawn(bin, profilePanelArgs(profile, ctx.settings))
  for (let waited = 0; waited < ctx.timeoutMs; waited += POLL_MS) {
    if (ctx.router.get(profile.name)?.server.hasConnection() === true) return child
    await launch.sleep(POLL_MS, ctx.signal)
  }
  if (ctx.router.get(profile.name)?.server.hasConnection() === true) return child
  log(`[dsh-browser] profile ${profile.name} did not connect within ${ctx.timeoutMs} ms`)
  throw new ProfileError('launch-failed', `Launched profile "${profile.name}" but the extension did not connect within ${ctx.timeoutMs} ms.`)
}

async function rollbackFailedOpen(
  key: string,
  child: SpawnedProcess | undefined,
  previousActive: string | undefined,
  ctx: OpenContext,
): Promise<void> {
  const target = child ?? ctx.state.owned.get(key)?.process
  ctx.state.pending.delete(key)
  ctx.state.owned.delete(key)
  try {
    if (target !== undefined) await terminateOwned({ profile: key, process: target }, ctx.deps)
  } finally {
    ctx.router.setActive(previousActive)
  }
}

async function bindListener(profile: BrowserProfile, ctx: OpenContext): Promise<void> {
  // a listener already open for this profile keeps its port; assignPort would see it as busy and move it
  const live = ctx.router.get(profile.name)
  if (live !== undefined) return
  const port = await ctx.store.assignPort(profile.name)
  await ctx.router.open(profile.name, port)
}

function resolveProfile(requested: string | undefined, ctx: OpenContext): BrowserProfile {
  const choice = chooseProfileName(requested, ctx.store, ctx.router.activeName())
  if (choice.create) {
    ctx.store.addProfile({
      name: choice.name,
      description: 'Default browser profile',
      userDataDir: profileDirFor(ctx.dshHome, choice.name),
      default: true,
    })
  }
  const found = ctx.store.get(choice.name)
  if (found === undefined) throw new ProfileError('unknown-profile', `unknown browser profile: ${choice.name}`)
  return found
}

async function launchProfile(profile: BrowserProfile, ctx: OpenContext): Promise<OpenResult> {
  const previousActive = ctx.router.activeName()
  prepareProfileDir(profile, ctx)
  const key = realKeyOf(profile, ctx)
  await clearExternalLock(profile, ctx)
  applyIdentityIfIdle(profile, ctx) // Fork addition: browser profiles
  await bindListener(profile, ctx)
  try {
    await spawnAndWait(profile, ctx, key)
  } catch (error) {
    await rollbackFailedOpen(key, undefined, previousActive, ctx)
    throw error
  }
  ctx.router.setActive(profile.name)
  return { outcome: 'launched', profile: profile.name, text: `Opened browser profile "${profile.name}"; browser_* tools are ready.` }
}

export function openProfile(requested: string | undefined, ctx: OpenContext): Promise<OpenResult> {
  return ctx.state.exclusive(async () => {
    const profile = resolveProfile(requested, ctx)
    if (ctx.router.get(profile.name)?.server.hasConnection() === true) {
      const outcome = ctx.router.activeName() === profile.name ? 'already-connected' : 'switched'
      ctx.router.setActive(profile.name)
      return { outcome, profile: profile.name, text: `Browser profile "${profile.name}" is connected and active.` }
    }
    return launchProfile(profile, ctx)
  })
}
