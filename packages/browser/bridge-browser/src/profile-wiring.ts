/**
 * Single mount point that turns the profile modules into the pieces `index.ts`
 * plugs in: a bridge view, an auth rule, the tool set and the resolve route.
 *
 * Why one file: `index.ts` is upstream code, so every fork line there is a
 * one-liner that calls into this module and nothing else. `DSH_BROWSER_PROFILES=off`
 * makes `mountProfiles` return `undefined` and `index.ts` then runs the exact
 * upstream path. Nothing here touches disk while mounting: the catalog is read
 * the first time a tool or the resolve route needs it, and an invalid catalog
 * is remembered (one warning, no retry) and answered by the upstream
 * single-browser launcher instead of failing the model's `browser_launch`.
 * Shutdown order matters: browsers dsh started are closed first, then every
 * listener, so no extension is left talking to a port that is about to vanish.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { registerBrowserGuidance } from './browser-guidance.ts'
import { LIST_TABS_TIMEOUT_MS, registerBrowserStatusTool, type StatusDeps } from './browser-status.ts'
import { answerPreflight, checkResolveAccess, corsHeaders, defaultExtCorsDeps, extAuthRule, extOriginPolicy, registerExtAuthorize } from './ext-cors.ts'
import type { ExtAuthRule, ExtCorsDeps } from './ext-cors.ts'
import { closeBrowser, defaultLaunchDeps, launchBrowser, launchSettingsFromEnv, LaunchState } from './launch-tool.ts'
import { defaultListenerDeps, ProfileRouter, type BridgeLike, type ListenerDeps } from './profile-bridge.ts'
import { defaultCatalogDeps, loadCatalog, ProfileError, profilesDisabled, type BrowserProfile, type CatalogDeps } from './profile-catalog.ts'
import { closeAllProfiles, closeOneProfile, createProfileFromTemplate, createProfileLaunchState, isOwnedByDsh as stateOwns, openProfile } from './profile-launch.ts'
import type { KillPolicy, OpenResult, ProfileLaunchDeps, ProfileLaunchState } from './profile-launch.ts'
import { defaultLockDeps, profileKey, readSingletonLock } from './profile-lock.ts'
import { createResolveHandler, resolveProfileFor, type ResolveServiceDeps } from './profile-resolve.ts'
import { defaultStoreDeps, parsePortRange, ProfileStore, type StoreDeps } from './profile-store.ts'
import { defaultTemplateFs } from './profile-template.ts'
import { registerProfileTools, type ProfileToolEnv, type SandboxPolicyLike } from './profile-tools.ts'
import type { BridgeServer } from './server.ts'

const RESOLVE_ROUTE_PATH = '/ext/profile/resolve'
const PROFILE_ID_HEX_CHARS = 16
const PROFILE_ID_HASH = 'sha256'

export interface ProfilesMount {
  readonly view: BridgeLike
  readonly extAuthRule: ExtAuthRule
  registerTools(ctx: Context): () => void
  mountRoutes(ctx: Context, token: string): () => void
  dispose(): Promise<void>
}

export interface ProfileWiringDeps {
  env: NodeJS.ProcessEnv
  catalog: CatalogDeps
  store: StoreDeps
  listener: ListenerDeps
  launch: ProfileLaunchDeps
  cors: ExtCorsDeps
  status: Omit<StatusDeps, 'ownedPid'>
}

export function defaultProfileWiringDeps(): ProfileWiringDeps {
  const { isConnected, ...launch } = defaultLaunchDeps(() => false)
  void isConnected
  const lock = defaultLockDeps()
  return {
    env: process.env,
    catalog: defaultCatalogDeps(),
    store: defaultStoreDeps(),
    listener: defaultListenerDeps(),
    launch: { launch, lock, template: defaultTemplateFs(), realpath: (path) => realpathSync(path), exists: (path) => existsSync(path), log: (message) => { console.warn(message) } },
    cors: defaultExtCorsDeps(),
    status: { readLock: (dir) => readSingletonLock(dir, lock), listTabsTimeoutMs: LIST_TABS_TIMEOUT_MS },
  }
}

/** Catalog and store are built on first use; a catalog-invalid failure is cached so it is reported once. */
function lazyStore(deps: ProfileWiringDeps): { get(): ProfileStore; valid(): boolean } {
  let store: ProfileStore | undefined
  let failure: ProfileError | undefined
  return {
    get: () => {
      if (store !== undefined) return store
      if (failure !== undefined) throw failure
      try {
        store = new ProfileStore(loadCatalog(deps.catalog), deps.store, parsePortRange(deps.env))
        return store
      } catch (error) {
        if (error instanceof ProfileError && error.code === 'catalog-invalid') failure = error
        throw error
      }
    },
    valid: () => failure === undefined,
  }
}

interface Core {
  readonly deps: ProfileWiringDeps
  readonly main: BridgeServer
  readonly router: ProfileRouter
  readonly state: ProfileLaunchState
  readonly store: ReturnType<typeof lazyStore>
  readonly bindings: Map<string, string>
  readonly upstream: LaunchState
}

function realKeyOf(profile: BrowserProfile, core: Core): string {
  const { exists, realpath } = core.deps.launch
  return exists(profile.userDataDir) ? realpath(profile.userDataDir) : profile.userDataDir
}

function resolveService(core: Core): ResolveServiceDeps {
  return {
    store: core.store.get,
    router: core.router,
    lockOf: (profile) => readSingletonLock(profile.userDataDir, core.deps.launch.lock),
    isOwnedByDsh: (profile) => stateOwns(core.state, realKeyOf(profile, core)),
    profileId: (profile) => createHash(PROFILE_ID_HASH)
      .update(profileKey(realKeyOf(profile, core), profile.profileDirectory)).digest('hex').slice(0, PROFILE_ID_HEX_CHARS),
    bindings: core.bindings,
  }
}

const upstreamDeps = (core: Core) => ({ ...core.deps.launch.launch, isConnected: () => core.main.hasConnection() })
const launchBase = (core: Core) => ({ deps: core.deps.launch, settings: launchSettingsFromEnv(core.deps.env), dshHome: core.deps.catalog.dshHome })

async function closeOwned(core: Core): Promise<number> {
  const upstream = await closeBrowser(upstreamDeps(core), core.upstream)
  return (await closeAllProfiles(core.state, core.deps.launch)) + (upstream.status === 'closed' ? 1 : 0)
}

// Fork addition: close exactly one profile's browser
async function closeOne(core: Core, name: string): Promise<boolean> {
  const profile = core.store.get().get(name)
  if (profile === undefined) throw new ProfileError('unknown-profile', `unknown browser profile: ${name}`)
  return closeOneProfile(core.state, realKeyOf(profile, core), core.deps.launch)
}

async function openUpstream(core: Core, signal: AbortSignal, timeoutMs: number): Promise<OpenResult> {
  const result = await launchBrowser(launchSettingsFromEnv(core.deps.env), upstreamDeps(core), { timeoutMs, signal }, core.upstream)
  return { outcome: result.status === 'connected' ? 'launched' : 'already-connected', profile: '', text: result.text }
}

function openWith(core: Core, ctx: Context): ProfileToolEnv['open'] {
  let warned = false
  return async (requested, killPolicy: KillPolicy, signal, timeoutMs) => {
    let store: ProfileStore
    try {
      store = core.store.get()
    } catch (error) {
      if (!(error instanceof ProfileError) || error.code !== 'catalog-invalid') throw error
      if (!warned) ctx.logger.warn(`browser profiles: catalog invalid, using the upstream browser_launch: ${error.message}`)
      warned = true
      return openUpstream(core, signal, timeoutMs)
    }
    return openProfile(requested, { store, router: core.router, state: core.state, ...launchBase(core), killPolicy, signal, timeoutMs })
  }
}

function toolEnv(core: Core, ctx: Context): ProfileToolEnv {
  const host = ctx as unknown as { get(key: string): SandboxPolicyLike | undefined }
  return {
    store: core.store.get,
    catalogValid: core.store.valid,
    router: core.router,
    open: openWith(core, ctx),
    closeAll: () => closeOwned(core),
    closeOne: (name) => closeOne(core, name),
    createProfile: (input) => createProfileFromTemplate(input, { store: core.store.get(), ...launchBase(core) }),
    killPolicyDeps: {
      sandboxPolicy: () => {
        const service = host.get('sandboxPolicy')
        return typeof service?.resolve === 'function' ? service : undefined
      },
      env: core.deps.env,
    },
  }
}

function registerTools(core: Core, ctx: Context): () => void {
  const env = toolEnv(core, ctx)
  const ownedPid = (profile: string): number | undefined => [...core.state.owned.values()].find((owned) => owned.profile === profile)?.process.pid
  const disposers = [
    registerProfileTools(ctx, env),
    registerBrowserStatusTool(ctx, env, { ...core.deps.status, ownedPid }),
    registerBrowserGuidance(ctx, core.deps.env),
  ]
  return () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }
}

function mountRoutes(core: Core, bindHost: string | undefined, ctx: Context, token: string): () => void {
  const policy = () => extOriginPolicy(core.deps.cors, bindHost)
  const service = resolveService(core)
  const handler = createResolveHandler({
    access: (req) => checkResolveAccess(req, policy(), token),
    preflight: (req, res) => { answerPreflight(req, res, policy()) },
    corsHeaders,
    resolve: (request) => resolveProfileFor(request, service),
  })
  const route: WebRoute & { auth: ExtAuthRule } = { kind: 'exact', path: RESOLVE_ROUTE_PATH, handler, auth: extAuthRule(policy) }
  const disposers = [ctx.webServer.register(route), registerExtAuthorize(ctx, policy)]
  return () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }
}

export function mountProfiles(
  main: BridgeServer,
  makeServer: (profile: string) => BridgeServer,
  onActiveChange: () => void,
  bindHost: string | undefined,
  deps: ProfileWiringDeps = defaultProfileWiringDeps(),
): ProfilesMount | undefined {
  if (profilesDisabled(deps.env)) return undefined
  const router = new ProfileRouter(main, { listener: deps.listener, makeServer, onActiveChange })
  const core: Core = { deps, main, router, state: createProfileLaunchState(), store: lazyStore(deps), bindings: new Map(), upstream: new LaunchState() }
  return {
    view: router,
    extAuthRule: extAuthRule(() => extOriginPolicy(deps.cors, bindHost)),
    registerTools: (ctx) => registerTools(core, ctx),
    mountRoutes: (ctx, token) => mountRoutes(core, bindHost, ctx, token),
    dispose: async () => {
      await closeOwned(core)
      await router.closeAll()
      core.bindings.clear()
    },
  }
}
