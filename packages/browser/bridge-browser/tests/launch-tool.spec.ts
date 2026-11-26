import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  BROWSER_CLOSE_TOOL,
  BROWSER_LAUNCH_TOOL,
  closeBrowser,
  LaunchState,
  type SpawnedProcess,
  extensionIdFromPath,
  launchBrowser,
  launchSettingsFromEnv,
  panelArgs,
  registerBrowserLaunchTool,
  startArgs,
  type LaunchDeps,
} from '../src/launch-tool.ts'

const SETTINGS = { browserBin: '', extensionDir: '/ext', profile: '' }

/** A fake process; `exits` simulates a launcher that forwarded to an existing instance. */
function proc(exits = false): SpawnedProcess & { kill: ReturnType<typeof vi.fn> } {
  let running = !exits
  return { pid: 42, alive: () => running, kill: vi.fn(() => { running = false }) }
}

function deps(overrides: Partial<LaunchDeps> = {}): LaunchDeps & { spawn: ReturnType<typeof vi.fn> } {
  return {
    isConnected: () => false,
    spawn: vi.fn(() => proc()),
    findBinary: () => '/usr/bin/chromium',
    extensionExists: () => true,
    sleep: async () => {},
    settleMs: 0,
    ...overrides,
  } as LaunchDeps & { spawn: ReturnType<typeof vi.fn> }
}

const opts = () => ({ timeoutMs: 50, signal: new AbortController().signal })

describe('helpers', () => {
  it('derives the Chromium unpacked-extension id (a-p alphabet, 32 chars)', () => {
    const id = extensionIdFromPath('/home/u/.dsh/browser-extension')
    expect(id).toMatch(/^[a-p]{32}$/)
    expect(extensionIdFromPath('/home/u/.dsh/browser-extension')).toBe(id)
  })

  it('builds phase argv with optional profile', () => {
    expect(startArgs(SETTINGS)).toContain('--load-extension=/ext')
    expect(startArgs({ ...SETTINGS, profile: '/p' })[0]).toBe('--user-data-dir=/p')
    expect(panelArgs(SETTINGS).at(-1)).toMatch(/^chrome-extension:\/\/[a-p]{32}\/panel\/index\.html$/)
  })

  it('reads settings from the environment', () => {
    const s = launchSettingsFromEnv({ DSH_BROWSER_BIN: ' /b ', DSH_BROWSER_EXTENSION_DIR: '/e', DSH_BROWSER_PROFILE: '/p' })
    expect(s).toEqual({ browserBin: '/b', extensionDir: '/e', profile: '/p' })
    expect(launchSettingsFromEnv({}).extensionDir).toMatch(/browser-extension$/)
  })
})

describe('launchBrowser', () => {
  it('is a no-op when already connected', async () => {
    const d = deps({ isConnected: () => true })
    await expect(launchBrowser(SETTINGS, d, opts())).resolves.toMatchObject({ status: 'already-connected' })
    expect(d.spawn).not.toHaveBeenCalled()
  })

  it('starts the browser, then opens the panel, then reports connected', async () => {
    let connected = false
    const d = deps({ isConnected: () => connected })
    d.spawn.mockImplementation((_bin: string, args: string[]) => {
      if (args.some(a => a.startsWith('chrome-extension://'))) connected = true
      return proc()
    })
    await expect(launchBrowser(SETTINGS, d, opts())).resolves.toMatchObject({ status: 'connected' })
    expect(d.spawn).toHaveBeenCalledTimes(2)
    expect(d.spawn.mock.calls[0]?.[1]).toContain('about:blank')
  })

  it('skips the panel phase when the browser connects on start', async () => {
    let connected = false
    const d = deps({ isConnected: () => connected })
    d.spawn.mockImplementation(() => { connected = true; return proc() })
    await launchBrowser(SETTINGS, d, opts())
    expect(d.spawn).toHaveBeenCalledOnce()
  })

  it('fails clearly without a browser binary or extension', async () => {
    await expect(launchBrowser(SETTINGS, deps({ findBinary: () => undefined }), opts())).rejects.toThrow(/DSH_BROWSER_BIN/)
    await expect(launchBrowser(SETTINGS, deps({ extensionExists: () => false }), opts())).rejects.toThrow(/DSH_BROWSER_EXTENSION_DIR/)
  })

  it('fails after the timeout when the extension never connects', async () => {
    await expect(launchBrowser(SETTINGS, deps(), opts())).rejects.toThrow(/did not connect/)
  })
})

describe('ownership and close', () => {
  it('shares one in-flight launch between concurrent calls', async () => {
    let connected = false
    const d = deps({ isConnected: () => connected })
    d.spawn.mockImplementation((_bin: string, args: string[]) => {
      if (args.some(a => a.startsWith('chrome-extension://'))) connected = true
      return proc()
    })
    const state = new LaunchState()
    await Promise.all([launchBrowser(SETTINGS, d, opts(), state), launchBrowser(SETTINGS, d, opts(), state)])
    expect(d.spawn).toHaveBeenCalledTimes(2)
  })

  it('reuses the owned browser: a relaunch only reopens the panel', async () => {
    let connected = false
    const d = deps({ isConnected: () => connected })
    d.spawn.mockImplementation((_bin: string, args: string[]) => {
      if (args.some(a => a.startsWith('chrome-extension://'))) connected = true
      return proc()
    })
    const state = new LaunchState()
    await launchBrowser(SETTINGS, d, opts(), state)
    connected = false // extension dropped, browser still running
    await launchBrowser(SETTINGS, d, opts(), state)
    expect(d.spawn).toHaveBeenCalledTimes(3)
    expect(d.spawn.mock.calls[2]?.[1].at(-1)).toMatch(/^chrome-extension:/)
  })

  it('closes the browser it launched, then forgets it', async () => {
    const browser = proc()
    let connected = false
    const d = deps({ isConnected: () => connected })
    d.spawn.mockImplementationOnce(() => browser).mockImplementation(() => { connected = true; return proc(true) })
    const state = new LaunchState()
    await launchBrowser(SETTINGS, d, opts(), state)
    await expect(closeBrowser(d, state)).resolves.toMatchObject({ status: 'closed' })
    expect(browser.kill).toHaveBeenCalledWith('SIGTERM')
    await expect(closeBrowser(d, state)).resolves.toMatchObject({ status: 'not-owned' })
  })

  it('never closes a browser it did not start (launcher forwarded and exited)', async () => {
    let connected = false
    const forwarded = proc(true)
    const d = deps({ isConnected: () => connected })
    d.spawn.mockImplementation(() => { connected = true; return forwarded })
    const state = new LaunchState()
    await launchBrowser(SETTINGS, d, opts(), state)
    await expect(closeBrowser(d, state)).resolves.toMatchObject({ status: 'not-owned' })
    expect(forwarded.kill).not.toHaveBeenCalled()
  })

  it('escalates to SIGKILL when the browser ignores SIGTERM', async () => {
    const stubborn: SpawnedProcess & { kill: ReturnType<typeof vi.fn> } = {
      pid: 7,
      alive: vi.fn(() => true),
      kill: vi.fn(),
    }
    stubborn.kill.mockImplementation((sig: string) => {
      if (sig === 'SIGKILL') (stubborn.alive as ReturnType<typeof vi.fn>).mockReturnValue(false)
    })
    const state = new LaunchState()
    state.owned = stubborn
    vi.useFakeTimers()
    try {
      const done = closeBrowser(deps({ sleep: async ms => { vi.advanceTimersByTime(ms) } }), state)
      await expect(done).resolves.toMatchObject({ status: 'closed' })
    } finally {
      vi.useRealTimers()
    }
    expect(stubborn.kill).toHaveBeenLastCalledWith('SIGKILL')
  })
})

describe('registerBrowserLaunchTool', () => {
  it('registers the tool and a prompt section, and disposes both', () => {
    const disposeTool = vi.fn()
    const disposeSection = vi.fn()
    const register = vi.fn(() => disposeTool)
    const section = vi.fn(() => disposeSection)
    const ctx = {
      tools: { register },
      get: (key: string) => key === 'systemPrompt' ? { section } : undefined,
    } as unknown as Context
    const dispose = registerBrowserLaunchTool(ctx, { hasConnection: () => true }, deps())
    const names = (register.mock.calls as unknown as Array<[{ name: string }]>).map(c => c[0].name)
    expect(names).toEqual([BROWSER_LAUNCH_TOOL, BROWSER_CLOSE_TOOL])
    expect(section).toHaveBeenCalledOnce()
    dispose()
    expect(disposeTool).toHaveBeenCalledTimes(2)
    expect(disposeSection).toHaveBeenCalledOnce()
  })
})
