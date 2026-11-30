// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

type Stored = Record<string, unknown>
type Listener = (...args: unknown[]) => void

function chromeEvent() {
  const listeners = new Set<Listener>()
  return {
    addListener: vi.fn((listener: Listener) => { listeners.add(listener) }),
    emit: (...args: unknown[]) => { for (const listener of listeners) listener(...args) },
  }
}

function panelPort() {
  const postMessage = vi.fn()
  const port = { name: 'dsh-panel', postMessage, onMessage: chromeEvent(), onDisconnect: chromeEvent() }
  return { port, postMessage }
}

function debuggerStub() {
  return {
    attach: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async () => ({})),
    onEvent: chromeEvent(),
    onDetach: chromeEvent(),
  }
}

function tabsStub() {
  return {
    get: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 1, url: 'https://example.com/' })),
    query: vi.fn(async () => []),
    remove: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => {}),
    onActivated: chromeEvent(),
    onUpdated: chromeEvent(),
    onReplaced: chromeEvent(),
    onRemoved: chromeEvent(),
  }
}

/** Minimal worker environment; `debuggerApi` toggles the devtools capability. */
function mockChrome(stored: Stored, debuggerApi: boolean) {
  const onConnect = chromeEvent()
  const set = vi.fn(async () => {})
  vi.stubGlobal('chrome', {
    alarms: { create: vi.fn(), clear: vi.fn(async () => true), onAlarm: chromeEvent() },
    notifications: { create: vi.fn(async () => ''), clear: vi.fn(async () => true), onClicked: chromeEvent() },
    runtime: {
      id: 'test-extension',
      getURL: (path: string) => `chrome-extension://test/${path}`,
      getPlatformInfo: vi.fn(async () => ({ os: 'linux', arch: 'x86-64', nacl_arch: 'x86-64' })),
      onConnect,
      onMessage: chromeEvent(),
    },
    sidePanel: { open: vi.fn(async () => {}), setPanelBehavior: vi.fn(async () => {}) },
    storage: {
      local: { get: vi.fn(async () => stored), set },
      session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
    },
    tabs: tabsStub(),
    webNavigation: { getAllFrames: vi.fn(async () => []), onCommitted: chromeEvent() },
    scripting: { executeScript: vi.fn(async () => []) },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: chromeEvent(), onRemoved: chromeEvent() },
    ...(debuggerApi ? { debugger: debuggerStub() } : {}),
  })
  return { onConnect, set }
}

/**
 * Boot the worker, connect a panel, force one unrelated settings write and
 * return the settings object the worker persisted plus the devtools status.
 */
async function bootAndPersist(stored: Stored, debuggerApi: boolean) {
  vi.stubGlobal('WebSocket', class { addEventListener(): void {} send(): void {} close(): void {} })
  const env = mockChrome(stored, debuggerApi)
  await import('../src/background/index.ts')
  const panel = panelPort()
  env.onConnect.emit(panel.port)
  panel.port.onMessage.emit({ type: 'settings', id: 'probe', settings: { approvalNotifications: false } })
  await vi.waitFor(() => { expect(env.set).toHaveBeenCalled() })
  const written = (env.set.mock.calls[0] as unknown as [Stored])[0].dshSettings as Record<string, unknown>
  const status = panel.postMessage.mock.calls.map(([m]) => m as Record<string, unknown>).find((m) => m.type === 'devtools.status')
  return { written, status }
}

afterEach(() => {
  vi.resetModules()
  vi.unstubAllGlobals()
})

describe('settings defaults', () => {
  it('fresh install defaults enable unrestricted control and devtools', async () => {
    const { written, status } = await bootAndPersist({}, true)

    expect(written.unrestrictedBrowserAccess).toBe(true)
    expect(written.allowDevTools).toBe(true)
    expect(status?.enabled).toBe(true)
  })

  it('stored false for either setting is kept', async () => {
    const both = await bootAndPersist({ dshSettings: { unrestrictedBrowserAccess: false, allowDevTools: false } }, true)
    expect(both.written.unrestrictedBrowserAccess).toBe(false)
    expect(both.written.allowDevTools).toBe(false)
    expect(both.status?.enabled).toBe(false)

    vi.resetModules()
    const onlyDevTools = await bootAndPersist({ dshSettings: { allowDevTools: false } }, true)
    expect(onlyDevTools.written.unrestrictedBrowserAccess).toBe(true)
    expect(onlyDevTools.written.allowDevTools).toBe(false)
  })

  it('devtools default stays off without debugger capability', async () => {
    const { written, status } = await bootAndPersist({}, false)

    expect(written.unrestrictedBrowserAccess).toBe(true)
    expect(written.allowDevTools).toBe(false)
    expect(status?.enabled).toBe(false)
  })
})
