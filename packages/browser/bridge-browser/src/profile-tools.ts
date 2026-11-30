/**
 * Model-facing tools for browser profiles: `browser_launch` (open a named
 * profile), `browser_close`, `browser_create_profile`, `browser_switch_profile`
 * and the system-prompt section that lists the profiles.
 *
 * Why a module apart from `launch-tool.ts`: that file is upstream code for one
 * browser. Profiles need a catalog, a per-profile bridge and a kill policy, so
 * the four tools live here and reuse only the tool names and `defineTool`.
 * Every collaborator arrives through `ProfileToolEnv`, which keeps the catalog
 * lazy: nothing touches disk at registration, and the cheap `when` of the
 * switch tool reads a cached flag instead of loading the store.
 *
 * Why the kill policy is computed per call: a browser that dsh did not start
 * may only be closed when the calling agent runs with full permission (sandbox
 * mode `danger-full-access`), or, without a sandbox service or agent, when the
 * operator set `DSH_BROWSER_KILL_EXTERNAL=1`. The decision source is logged so
 * it can be audited. Ports are never shown to the model, only `browser_status`
 * reports them.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { BROWSER_CLOSE_TOOL, BROWSER_LAUNCH_TOOL } from './launch-tool.ts'
import type { ProfileRouter } from './profile-bridge.ts'
import { isValidProfileName, ProfileError } from './profile-catalog.ts'
import type { BrowserProfile } from './profile-catalog.ts'
import { DEFAULT_PROFILE_CONNECT_TIMEOUT_MS } from './profile-launch.ts'
import type { KillPolicy, OpenResult } from './profile-launch.ts'
import type { ProfileStore } from './profile-store.ts'

export const BROWSER_CREATE_PROFILE_TOOL = 'browser_create_profile'
export const BROWSER_SWITCH_PROFILE_TOOL = 'browser_switch_profile'
export const PROFILE_SECTION_NAME = 'tool:bridge-browser-profiles'
export const PROFILE_SECTION_ORDER = 109
export const KILL_EXTERNAL_ENV = 'DSH_BROWSER_KILL_EXTERNAL'

/** Multiplier on the default connect budget that caps a caller-supplied timeout. */
const MAX_TIMEOUT_FACTOR = 4

/** Extra time for the settle phase and listener bind on top of the connect budget. */
const TOOL_OVERHEAD_MS = 10_000

/** Budget for `browser_close` (SIGTERM grace plus SIGKILL). */
const CLOSE_TOOL_TIMEOUT_MS = 10_000

const FULL_ACCESS_MODE = 'danger-full-access'

export interface SandboxPolicyLike {
  resolve(request: { session?: unknown }): { mode: string }
}

export interface KillPolicyDeps {
  sandboxPolicy(): SandboxPolicyLike | undefined
  env: NodeJS.ProcessEnv
}

export interface ProfileToolEnv {
  store(): ProfileStore
  catalogValid(): boolean
  router: ProfileRouter
  open(requested: string | undefined, killPolicy: KillPolicy, signal: AbortSignal, timeoutMs: number): Promise<OpenResult>
  closeAll(): Promise<number>
  closeOne(name: string): Promise<boolean> // Fork addition: close one profile
  createProfile(input: { name: string; description: string; useFor?: readonly string[] }): Promise<{ port: number }>
  killPolicyDeps: KillPolicyDeps
}

/** Whether dsh may close a browser it did not start, and which source decided. */
export function killPolicyFor(exec: { agent?: { session: unknown } }, deps: KillPolicyDeps): KillPolicy {
  const sandbox = deps.sandboxPolicy()
  if (sandbox !== undefined && exec.agent !== undefined) {
    const { mode } = sandbox.resolve({ session: exec.agent.session })
    if (mode === FULL_ACCESS_MODE) return { allowed: true, source: 'sandbox-policy' }
    return { allowed: false, source: 'sandbox-policy', reason: `sandbox mode is ${mode}, not ${FULL_ACCESS_MODE}` }
  }
  if (deps.env[KILL_EXTERNAL_ENV] === '1') return { allowed: true, source: 'env' }
  return { allowed: false, source: 'env', reason: `${KILL_EXTERNAL_ENV} is not 1` }
}

function profileLine(profile: BrowserProfile, router: ProfileRouter): string {
  const tags = [
    router.activeName() === profile.name ? ' [active]' : '',
    router.get(profile.name)?.server.hasConnection() === true ? ' [open]' : '',
  ].join('')
  const useFor = profile.useFor === undefined || profile.useFor.length === 0 ? '' : ` (use for: ${profile.useFor.join(', ')})`
  return `- ${profile.name}${tags}: ${profile.description}${useFor}`
}

/** Text of the profiles section; never contains a port. */
export function profileSectionText(env: ProfileToolEnv): string {
  const header = `Browser profiles (each is a separate browser with its own logins). Pick one with ${BROWSER_LAUNCH_TOOL} {profile} `
    + `or ${BROWSER_SWITCH_PROFILE_TOOL} {name}; ${BROWSER_CREATE_PROFILE_TOOL} adds a blank one.`
  if (!env.catalogValid()) return `${header}\nThe profile catalog is invalid; fix it before using profiles.`
  try {
    const lines = env.store().list().map(profile => profileLine(profile, env.router))
    return lines.length === 0 ? header : `${header}\n${lines.join('\n')}`
  } catch {
    return `${header}\nThe profile catalog could not be loaded.`
  }
}

function describePolicy(policy: KillPolicy): string {
  return `browser profiles: kill policy source=${policy.source} allowed=${String(policy.allowed)}`
}

function timeoutFrom(value: unknown): number {
  const cap = DEFAULT_PROFILE_CONNECT_TIMEOUT_MS * MAX_TIMEOUT_FACTOR
  return typeof value === 'number' && value > 0 ? Math.min(value, cap) : DEFAULT_PROFILE_CONNECT_TIMEOUT_MS
}

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string', required: true } },
  },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: (value as { text: string }).text }],
} as const

type RunContext = { signal: AbortSignal; agent?: { session: unknown } }

function launchTool(ctx: Context, env: ProfileToolEnv) {
  return defineTool({
    name: BROWSER_LAUNCH_TOOL,
    description: 'Open a browser profile with the dsh extension and wait until it connects to the bridge, then make it the active one. '
      + 'Without `profile` it uses the active profile, else the default. Call this first whenever a browser_* tool fails with '
      + '"no browser extension is connected" or "is not connected". Safe to call repeatedly: returns immediately when already connected.',
    parameters: {
      profile: { type: 'string', description: 'Profile name from the profiles list. Omit for the active or default profile.' },
      timeoutMs: {
        type: 'number',
        description: `How long to wait for the extension to connect. Defaults to ${String(DEFAULT_PROFILE_CONNECT_TIMEOUT_MS)}.`,
      },
    },
    timeoutMs: DEFAULT_PROFILE_CONNECT_TIMEOUT_MS * MAX_TIMEOUT_FACTOR + TOOL_OVERHEAD_MS,
    output: TEXT_OUTPUT,
    execute: async (args, exec: RunContext) => {
      const input = args as { profile?: string; timeoutMs?: number }
      const policy = killPolicyFor(exec, env.killPolicyDeps)
      ctx.logger.info(describePolicy(policy))
      const result = await env.open(input.profile, policy, exec.signal, timeoutFrom(input.timeoutMs))
      return { text: result.text }
    },
  })
}

function switchTool(ctx: Context, env: ProfileToolEnv) {
  return defineTool({
    name: BROWSER_SWITCH_PROFILE_TOOL,
    description: 'Make another browser profile the active one for browser_* tools. A profile that is already connected only becomes '
      + 'active; a closed profile is opened first (same flow as browser_launch). Other connected profiles stay open.',
    parameters: { name: { type: 'string', required: true, description: 'Profile name from the profiles list.' } },
    timeoutMs: DEFAULT_PROFILE_CONNECT_TIMEOUT_MS * MAX_TIMEOUT_FACTOR + TOOL_OVERHEAD_MS,
    output: TEXT_OUTPUT,
    execute: async (args, exec: RunContext) => {
      const { name } = args as { name: string }
      const policy = killPolicyFor(exec, env.killPolicyDeps)
      ctx.logger.info(describePolicy(policy))
      if (env.store().get(name) === undefined) throw new ProfileError('unknown-profile', `unknown browser profile: ${name}`)
      if (env.router.get(name)?.server.hasConnection() === true) {
        env.router.setActive(name)
        return { text: `Browser profile "${name}" is connected and now active.` }
      }
      const result = await env.open(name, policy, exec.signal, DEFAULT_PROFILE_CONNECT_TIMEOUT_MS)
      return { text: result.text }
    },
  })
}

function createTool(env: ProfileToolEnv) {
  return defineTool({
    name: BROWSER_CREATE_PROFILE_TOOL,
    description: 'Create a new blank browser profile (no logins, cookies or history) without opening it. '
      + `Open it afterwards with ${BROWSER_LAUNCH_TOOL} {profile} or ${BROWSER_SWITCH_PROFILE_TOOL} {name}.`,
    parameters: {
      name: { type: 'string', required: true, description: 'Lowercase letters, digits, "_" or "-", at most 64 characters.' },
      description: { type: 'string', required: true, description: 'What this profile is for.' },
      useFor: { type: 'array', items: { type: 'string' }, description: 'Short tags for the tasks this profile suits.' },
    },
    timeoutMs: CLOSE_TOOL_TIMEOUT_MS,
    output: TEXT_OUTPUT,
    execute: async (args) => {
      const input = args as { name: string; description: string; useFor?: string[] }
      if (!isValidProfileName(input.name)) throw new ProfileError('invalid-name', `invalid profile name: ${input.name}`)
      await env.createProfile({
        name: input.name,
        description: input.description,
        ...(input.useFor === undefined ? {} : { useFor: input.useFor }),
      })
      return { text: `Created blank profile "${input.name}". It is not open yet.` }
    },
  })
}

function closeTool(env: ProfileToolEnv) {
  return defineTool({
    name: BROWSER_CLOSE_TOOL,
    description: `Close browsers that ${BROWSER_LAUNCH_TOOL} opened. Pass profile to close only that profile's browser; `
      + 'without profile it closes every browser dsh started. '
      + 'It never closes a browser the user opened themselves. The active profile stays selected for the next launch.',
    parameters: {
      profile: { type: 'string', description: 'Close only this profile\'s browser; other profiles stay open.' },
    },
    timeoutMs: CLOSE_TOOL_TIMEOUT_MS * 2,
    output: TEXT_OUTPUT,
    execute: async (args) => {
      const { profile } = args as { profile?: string }
      if (profile !== undefined) {
        if (!isValidProfileName(profile)) throw new ProfileError('invalid-name', `invalid profile name: ${profile}`)
        return {
          text: await env.closeOne(profile)
            ? `Closed the browser of profile "${profile}"; other profiles were left open.`
            : `No browser started by dsh is running for profile "${profile}".`,
        }
      }
      const closed = await env.closeAll()
      return {
        text: closed === 0
          ? 'No browser started by dsh is running; the user\'s own browsers were left open.'
          : `Closed ${String(closed)} browser(s) started by dsh.`,
      }
    },
  })
}

/** Register the four profile tools and section 109; returns a disposer for all of them. */
export function registerProfileTools(ctx: Context, env: ProfileToolEnv): () => void {
  const disposers = [
    ctx.tools.register(launchTool(ctx, env)),
    ctx.tools.register(closeTool(env)),
    ctx.tools.register(createTool(env)),
    ctx.tools.register(switchTool(ctx, env), { when: () => env.catalogValid() }),
  ]
  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt !== undefined) {
    disposers.push(systemPrompt.section({
      name: PROFILE_SECTION_NAME,
      order: PROFILE_SECTION_ORDER,
      text: () => profileSectionText(env),
    }))
  }
  return () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }
}
