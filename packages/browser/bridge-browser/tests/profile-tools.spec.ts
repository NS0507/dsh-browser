import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ProfileError } from '../src/profile-catalog.ts'
import type { BrowserProfile } from '../src/profile-catalog.ts'
import type { ProfileRouter } from '../src/profile-bridge.ts'
import type { KillPolicy } from '../src/profile-launch.ts'
import {
  BROWSER_CREATE_PROFILE_TOOL,
  BROWSER_SWITCH_PROFILE_TOOL,
  KILL_EXTERNAL_ENV,
  killPolicyFor,
  PROFILE_SECTION_NAME,
  PROFILE_SECTION_ORDER,
  profileSectionText,
  registerProfileTools,
} from '../src/profile-tools.ts'
import type { KillPolicyDeps, ProfileToolEnv } from '../src/profile-tools.ts'
import type { ProfileStore } from '../src/profile-store.ts'

const SIGNAL = new AbortController().signal
const ALLOWED_ENV: KillPolicy = { allowed: true, source: 'env' }

function profile(name: string, extra: Partial<BrowserProfile> = {}): BrowserProfile {
  return { name, description: `${name} profile`, userDataDir: `/h/browserprofile/${name}`, ...extra }
}

interface FakeRouter {
  active: string | undefined
  connected: Set<string>
  setActive: ReturnType<typeof vi.fn>
  closeAll: ReturnType<typeof vi.fn>
}

function makeRouter(active?: string, connected: string[] = []): FakeRouter {
  const state: FakeRouter = {
    active,
    connected: new Set(connected),
    setActive: vi.fn((name: string | undefined) => { state.active = name }),
    closeAll: vi.fn(async () => {}),
  }
  return state
}

function asRouter(fake: FakeRouter): ProfileRouter {
  return {
    activeName: () => fake.active,
    get: (name: string) => (fake.connected.has(name) ? { server: { hasConnection: () => true } } : undefined),
    setActive: fake.setActive,
    closeAll: fake.closeAll,
  } as unknown as ProfileRouter
}

function makeEnv(options: Partial<Omit<ProfileToolEnv, 'router'>> & { profiles?: BrowserProfile[]; router?: FakeRouter } = {}) {
  const { router, profiles: given, ...overrides } = options
  const fakeRouter = router ?? makeRouter()
  const profiles = given ?? [profile('main', { useFor: ['work'] })]
  const store = vi.fn(() => ({
    list: () => profiles,
    get: (name: string) => profiles.find(entry => entry.name === name),
  }) as unknown as ProfileStore)
  const open = vi.fn(async (name: string | undefined) => ({ outcome: 'launched' as const, profile: name ?? 'main', text: `opened ${name ?? 'main'}` }))
  const closeAll = vi.fn(async () => 2)
  const closeOne = vi.fn(async (name: string) => name === 'bob')
  const createProfile = vi.fn(async () => ({ port: 61234 }))
  const catalogValid = vi.fn(() => true)
  const env: ProfileToolEnv = {
    store,
    catalogValid,
    router: asRouter(fakeRouter),
    open,
    closeAll,
    closeOne,
    createProfile,
    killPolicyDeps: { sandboxPolicy: () => undefined, env: {} },
    ...overrides,
  } as ProfileToolEnv
  return { env, store, open, closeAll, closeOne, createProfile, catalogValid, fakeRouter }
}

interface Registered {
  name: string
  execute(args: unknown, exec: unknown): Promise<{ text: string }>
}

function makeCtx(withPrompt = true) {
  const tools = new Map<string, Registered>()
  const options = new Map<string, { when?: () => boolean }>()
  const toolDisposers: Array<ReturnType<typeof vi.fn>> = []
  const sections: Array<{ name: string; order: number; text: () => string }> = []
  const sectionDisposer = vi.fn()
  const info = vi.fn()
  const ctx = {
    tools: {
      register: vi.fn((definition: Registered, option?: { when?: () => boolean }) => {
        tools.set(definition.name, definition)
        if (option !== undefined) options.set(definition.name, option)
        const dispose = vi.fn()
        toolDisposers.push(dispose)
        return dispose
      }),
    },
    get: (name: string) => (name === 'systemPrompt' && withPrompt
      ? { section: (section: { name: string; order: number; text: () => string }) => { sections.push(section); return sectionDisposer } }
      : undefined),
    logger: { info, warn: vi.fn(), error: vi.fn() },
  } as unknown as Context
  return { ctx, tools, options, toolDisposers, sections, sectionDisposer, info }
}

function run(registered: ReturnType<typeof makeCtx>, name: string, args: unknown, exec: Record<string, unknown> = {}) {
  const tool = registered.tools.get(name)
  if (tool === undefined) throw new Error(`tool not registered: ${name}`)
  return tool.execute(args, { signal: SIGNAL, ...exec })
}

describe('registerProfileTools', () => {
  it('registers four tools and returns disposer', () => {
    const { env } = makeEnv()
    const registered = makeCtx()
    const dispose = registerProfileTools(registered.ctx, env)
    expect([...registered.tools.keys()].sort()).toEqual([
      'browser_close',
      BROWSER_CREATE_PROFILE_TOOL,
      'browser_launch',
      BROWSER_SWITCH_PROFILE_TOOL,
    ].sort())
    dispose()
    expect(registered.toolDisposers).toHaveLength(4)
    for (const toolDispose of registered.toolDisposers) expect(toolDispose).toHaveBeenCalledTimes(1)
    expect(registered.sectionDisposer).toHaveBeenCalledTimes(1)
  })

  it('disposer is idempotent', () => {
    const { env } = makeEnv()
    const registered = makeCtx()
    const dispose = registerProfileTools(registered.ctx, env)
    dispose()
    dispose()
    for (const toolDispose of registered.toolDisposers) expect(toolDispose).toHaveBeenCalledTimes(1)
    expect(registered.sectionDisposer).toHaveBeenCalledTimes(1)
  })

  it('launch clamps the timeout and falls back to the default', async () => {
    const { env, open } = makeEnv()
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    await run(registered, 'browser_launch', { timeoutMs: 99_999_999 })
    await run(registered, 'browser_launch', { timeoutMs: -5 })
    await run(registered, 'browser_launch', {})
    const [capped, negative, absent] = open.mock.calls.map(call => call[3] as number)
    expect(capped).toBeGreaterThan(negative as number)
    expect(capped).toBeLessThan(99_999_999)
    expect(negative).toBe(absent)
  })

  it('launch passes profile param to open', async () => {
    const { env, open } = makeEnv()
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    const result = await run(registered, 'browser_launch', { profile: 'w', timeoutMs: 1_000 }, { agent: undefined })
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0]?.[0]).toBe('w')
    expect(open.mock.calls[0]?.[3]).toBe(1_000)
    expect(result.text).toBe('opened w')
  })

  it('create validates name and does not launch', async () => {
    const { env, open, createProfile } = makeEnv()
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    await expect(run(registered, BROWSER_CREATE_PROFILE_TOOL, { name: '../x', description: 'd' })).rejects.toMatchObject({ code: 'invalid-name' })
    await expect(run(registered, BROWSER_CREATE_PROFILE_TOOL, { name: '_template', description: 'd' })).rejects.toMatchObject({ code: 'invalid-name' })
    expect(createProfile).not.toHaveBeenCalled()
    const result = await run(registered, BROWSER_CREATE_PROFILE_TOOL, { name: 'ok', description: 'd', useFor: ['x'] })
    expect(createProfile).toHaveBeenCalledWith({ name: 'ok', description: 'd', useFor: ['x'] })
    expect(open).not.toHaveBeenCalled()
    expect(result.text).toContain('ok')
    expect(result.text).not.toContain('61234')
    expect(result.text).not.toMatch(/\b6[1-4]\d{3}\b/)
  })

  it('switch to connected profile only sets active', async () => {
    const router = makeRouter('main', ['main', 'w'])
    const { env, open } = makeEnv({ router, profiles: [profile('main'), profile('w')] })
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    const result = await run(registered, BROWSER_SWITCH_PROFILE_TOOL, { name: 'w' })
    expect(router.setActive).toHaveBeenCalledWith('w')
    expect(open).not.toHaveBeenCalled()
    expect(result.text).toContain('w')
  })

  it('switch to closed profile runs launch flow', async () => {
    const { env, open } = makeEnv({ profiles: [profile('main'), profile('w')] })
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    const result = await run(registered, BROWSER_SWITCH_PROFILE_TOOL, { name: 'w' })
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0]?.[0]).toBe('w')
    expect(result.text).toBe('opened w')
    await expect(run(registered, BROWSER_SWITCH_PROFILE_TOOL, { name: 'nope' })).rejects.toMatchObject({ code: 'unknown-profile' })
  })

  it('switch to externally locked profile returns policy error', async () => {
    const open = vi.fn(async () => {
      throw new ProfileError('locked-external', 'Profile "w" is held by a browser dsh did not start (pid 4242).')
    })
    const { env } = makeEnv({ profiles: [profile('w')], open })
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    const failure = run(registered, BROWSER_SWITCH_PROFILE_TOOL, { name: 'w' })
    await expect(failure).rejects.toMatchObject({ code: 'locked-external' })
    await expect(failure).rejects.toThrow(/pid 4242/)
    expect(open.mock.calls[0]?.[1]).toMatchObject({ allowed: false })
  })

  it('when is cheap and side-effect free', () => {
    const { env, store, catalogValid } = makeEnv()
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    const when = registered.options.get(BROWSER_SWITCH_PROFILE_TOOL)?.when
    expect(when).toBeTypeOf('function')
    for (let call = 0; call < 100; call += 1) expect(when?.()).toBe(true)
    expect(store).not.toHaveBeenCalled()
    expect(catalogValid).toHaveBeenCalledTimes(100)
    catalogValid.mockReturnValue(false)
    expect(when?.()).toBe(false)
  })

  it('section order 109 lists profiles with tags and useFor, without port', () => {
    const router = makeRouter('main', ['main', 'w'])
    const { env } = makeEnv({
      router,
      profiles: [
        profile('main', { useFor: ['coding'], port: 61001 }),
        profile('w', { useFor: ['banking', 'mail'], port: 61002 }),
        profile('idle'),
      ],
    })
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    expect(registered.sections).toHaveLength(1)
    const section = registered.sections[0]
    expect(section?.name).toBe(PROFILE_SECTION_NAME)
    expect(section?.order).toBe(PROFILE_SECTION_ORDER)
    expect(PROFILE_SECTION_ORDER).toBe(109)
    const text = section?.text() ?? ''
    expect(text).toContain('main [active] [open]')
    expect(text).toContain('w [open]')
    expect(text).toContain('coding')
    expect(text).toContain('banking, mail')
    expect(text).not.toMatch(/\b6[1-4]\d{3}\b/)
    expect(profileSectionText(env)).toBe(text)
  })

  it('close with profile closes only that profile', async () => {
    const router = makeRouter('alice', ['alice', 'bob'])
    const { env, closeAll, closeOne } = makeEnv({ router, profiles: [profile('alice'), profile('bob')] })
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    const result = await run(registered, 'browser_close', { profile: 'bob' })
    expect(closeOne).toHaveBeenCalledWith('bob')
    expect(closeAll).not.toHaveBeenCalled()
    expect(router.active).toBe('alice')
    expect(result.text).toContain('"bob"')
    const none = await run(registered, 'browser_close', { profile: 'alice' })
    expect(none.text).toContain('No browser')
  })

  it('close closes all dsh browsers and keeps active name', async () => {
    const router = makeRouter('w', ['w'])
    const { env, closeAll } = makeEnv({ router, profiles: [profile('w')] })
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    const result = await run(registered, 'browser_close', {})
    expect(closeAll).toHaveBeenCalledTimes(1)
    expect(router.closeAll).not.toHaveBeenCalled()
    expect(router.setActive).not.toHaveBeenCalled()
    expect(router.active).toBe('w')
    expect(result.text).toContain('2 browser')
  })
})

describe('killPolicyFor', () => {
  const session = { id: 's1' }
  function sandbox(mode: string): KillPolicyDeps & { resolve: ReturnType<typeof vi.fn> } {
    const resolve = vi.fn(() => ({ mode }))
    return { sandboxPolicy: () => ({ resolve }), env: { [KILL_EXTERNAL_ENV]: '1' }, resolve }
  }

  it('kill policy from sandbox mode', () => {
    const full = sandbox('danger-full-access')
    expect(killPolicyFor({ agent: { session } }, full)).toEqual({ allowed: true, source: 'sandbox-policy' })
    expect(full.resolve).toHaveBeenCalledWith({ session })
    const limited = sandbox('workspace-write')
    const policy = killPolicyFor({ agent: { session } }, limited)
    expect(policy).toMatchObject({ allowed: false, source: 'sandbox-policy' })
    expect(policy.allowed ? '' : policy.reason).toContain('workspace-write')
  })

  it('kill policy falls back to env without service or agent', () => {
    const withEnv: KillPolicyDeps = { sandboxPolicy: () => undefined, env: { [KILL_EXTERNAL_ENV]: '1' } }
    expect(killPolicyFor({ agent: { session } }, withEnv)).toEqual({ allowed: true, source: 'env' })
    expect(killPolicyFor({}, { ...sandbox('workspace-write'), env: { [KILL_EXTERNAL_ENV]: '1' } })).toEqual({ allowed: true, source: 'env' })
    const noEnv: KillPolicyDeps = { sandboxPolicy: () => undefined, env: {} }
    expect(killPolicyFor({ agent: { session } }, noEnv)).toMatchObject({ allowed: false, source: 'env' })
    expect(killPolicyFor({}, { sandboxPolicy: () => undefined, env: { [KILL_EXTERNAL_ENV]: '0' } })).toMatchObject({ allowed: false })
  })

  it('kill policy logs the source', async () => {
    const { env, open } = makeEnv({ profiles: [profile('w')] })
    env.killPolicyDeps.env = { [KILL_EXTERNAL_ENV]: '1' }
    const registered = makeCtx()
    registerProfileTools(registered.ctx, env)
    await run(registered, 'browser_launch', {})
    expect(registered.info).toHaveBeenCalledTimes(1)
    expect(String(registered.info.mock.calls[0]?.[0])).toMatch(/source=env/)
    expect(String(registered.info.mock.calls[0]?.[0])).toMatch(/allowed=true/)
    expect(open.mock.calls[0]?.[1]).toEqual(ALLOWED_ENV)
    env.killPolicyDeps.sandboxPolicy = () => ({ resolve: () => ({ mode: 'workspace-write' }) })
    await run(registered, BROWSER_SWITCH_PROFILE_TOOL, { name: 'w' }, { agent: { session: {} } })
    expect(registered.info).toHaveBeenCalledTimes(2)
    expect(String(registered.info.mock.calls[1]?.[0])).toMatch(/source=sandbox-policy/)
    expect(String(registered.info.mock.calls[1]?.[0])).toMatch(/allowed=false/)
  })
})
