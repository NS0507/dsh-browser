// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static instances: FakeWebSocket[] = []

  readyState = FakeWebSocket.CONNECTING
  readonly sent: unknown[] = []

  constructor(readonly url: string) {
    super()
    FakeWebSocket.instances.push(this)
  }

  send(value: string): void {
    this.sent.push(JSON.parse(value))
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN
    this.dispatchEvent(new Event('open'))
  }

  receive(frame: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.readyState = FakeWebSocket.CLOSED
    this.dispatchEvent(new CloseEvent('close', { code, reason }))
  }
}

function chromeEvent<T extends unknown[]>() {
  const listeners = new Set<(...args: T) => void>()
  return {
    addListener: vi.fn((listener: (...args: T) => void) => { listeners.add(listener) }),
    removeListener: vi.fn((listener: (...args: T) => void) => { listeners.delete(listener) }),
    emit: (...args: T) => { for (const listener of listeners) listener(...args) },
  }
}

function panelPort() {
  const onMessage = chromeEvent<[unknown]>()
  const onDisconnect = chromeEvent<[]>()
  const port = { name: 'dsh-panel', postMessage: vi.fn(), onMessage, onDisconnect } as unknown as chrome.runtime.Port
  return { onDisconnect, onMessage, port }
}

function browserTab(url: string): chrome.tabs.Tab {
  return {
    id: 1,
    index: 0,
    pinned: false,
    highlighted: true,
    active: true,
    incognito: false,
    selected: true,
    discarded: false,
    autoDiscardable: true,
    groupId: -1,
    windowId: 1,
    title: 'Page',
    url,
  }
}

afterEach(() => {
  vi.resetModules()
  vi.unstubAllGlobals()
  FakeWebSocket.instances = []
})


// Fork addition: first browser_navigate after browser_launch (no side-panel session binding yet).
async function boot() {
  let currentTab = browserTab('about:blank')
  let tabGone = false
  const onConnect = chromeEvent<[chrome.runtime.Port]>()
  const onRemoved = chromeEvent<[number]>()
  const sessionData: Record<string, unknown> = {}
  const sendMessage = vi.fn(async (_tabId: number, message: unknown) => {
    const name = (message as { action?: string }).action
    return name === undefined ? undefined : { ok: true, result: { text: 'snapshot' } }
  })
  vi.stubGlobal('chrome', {
    alarms: { create: vi.fn(), clear: vi.fn(async () => true), onAlarm: chromeEvent<[chrome.alarms.Alarm]>() },
    notifications: { create: vi.fn(async () => ''), clear: vi.fn(async () => true), onClicked: chromeEvent<[string]>() },
    runtime: {
      id: 'test-extension',
      getURL: (path: string) => `chrome-extension://test/${path}`,
      onConnect,
      onMessage: chromeEvent<[unknown, chrome.runtime.MessageSender, (response: unknown) => void]>(),
    },
    sidePanel: { open: vi.fn(async () => {}), setPanelBehavior: vi.fn(async () => {}) },
    storage: {
      local: {
        get: vi.fn(async () => ({
          dshSettings: { bridgeUrl: 'wss://bridge.example/ext/bridge', sharePageContent: 'auto', trustedActionOrigins: ['https://example.com'] },
        })),
        set: vi.fn(async () => {}),
      },
      session: {
        get: vi.fn(async (key: string) => ({ [key]: sessionData[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(sessionData, items) }),
        remove: vi.fn(async (key: string) => { delete sessionData[key] }),
      },
    },
    tabs: {
      get: vi.fn(async () => { if (tabGone) throw new Error('No tab with id: 1'); return currentTab }),
      query: vi.fn(async () => (tabGone ? [] : [currentTab])),
      sendMessage,
      update: vi.fn(async (_id: number, props: { url?: string }) => { currentTab = browserTab(props.url ?? currentTab.url!); return currentTab }),
      onActivated: chromeEvent<[{ tabId: number; windowId: number }]>(),
      onUpdated: chromeEvent<[number, chrome.tabs.TabChangeInfo, chrome.tabs.Tab]>(),
      onReplaced: chromeEvent<[number, number]>(),
      onRemoved,
    },
    scripting: { executeScript: vi.fn(async () => []) },
    webNavigation: {
      getAllFrames: vi.fn(async () => [{ tabId: 1, frameId: 0, parentFrameId: -1, documentId: 'document-1', url: currentTab.url! }]),
      onCommitted: chromeEvent<[{ tabId: number; frameId: number }]>(),
    },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: chromeEvent<[number]>(), onRemoved: chromeEvent<[number]>() },
  } as unknown as typeof chrome)
  vi.stubGlobal('WebSocket', FakeWebSocket)
  await import('../src/background/index.ts')
  const panel = panelPort()
  onConnect.emit(panel.port)
  await vi.waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
  const socket = FakeWebSocket.instances[0]!
  socket.open()
  await vi.waitFor(() => { expect(socket.sent).toContainEqual(expect.objectContaining({ t: 'hello' })) })
  socket.receive({ t: 'hello.ok', caps: { textOnly: true, snapshotMaxChars: 32_000, maxInteractiveItems: 60 } })
  const call = async (id: string, sessionId: string): Promise<{ ok?: boolean; error?: { message?: string } } & Record<string, unknown>> => {
    socket.receive({ t: 'tool.call', id, name: 'browser_navigate', args: { url: 'https://example.com/target' }, expiresAt: Date.now() + 10_000, sessionId })
    await vi.waitFor(() => { expect(socket.sent).toContainEqual(expect.objectContaining({ t: 'tool.result', id })) })
    return socket.sent.find((frame) => (frame as { t?: string; id?: string }).t === 'tool.result' && (frame as { id?: string }).id === id) as never
  }
  return { call, closeTab: () => { tabGone = true; onRemoved.emit(1) } }
}

describe('first navigate after launch', () => {
  it('binds an unmapped session to the current tab instead of reporting a closed tab', async () => {
    const { call } = await boot()
    const result = await call('first', 'harness-agent')
    expect(JSON.stringify(result)).not.toContain('controlled tab was closed')
    expect(result).toMatchObject({ t: 'tool.result', id: 'first' })
  })

  it('keeps a session fail-closed once its own tab was closed', async () => {
    const { call, closeTab } = await boot()
    await call('first', 'harness-agent')
    closeTab()
    const result = await call('after-close', 'harness-agent')
    expect(JSON.stringify(result)).toContain('controlled tab was closed')
  })
})
