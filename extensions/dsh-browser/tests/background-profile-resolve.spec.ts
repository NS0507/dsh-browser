// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

const MAIN_BRIDGE = 'ws://127.0.0.1:3080/ext/bridge'
const PROFILE_BRIDGE = 'ws://127.0.0.1:61001/ext/bridge'
const EXTENSION_ID = 'test-extension'
const PANEL_URL = `chrome-extension://${EXTENSION_ID}/panel/index.html`
const RETRY_WAIT_MS = 5_000
const INSTALL_ID = '11111111-2222-4333-8444-555555555555'

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static instances: FakeWebSocket[] = []

  readyState = FakeWebSocket.CONNECTING

  constructor(readonly url: string) {
    super()
    FakeWebSocket.instances.push(this)
  }

  send(): void {}

  close(): void {
    this.readyState = FakeWebSocket.CLOSED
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

function panelPort(senderUrl: string | undefined) {
  const onMessage = chromeEvent<[unknown]>()
  const onDisconnect = chromeEvent<[]>()
  const postMessage = vi.fn()
  const port = {
    name: 'dsh-panel',
    postMessage,
    onMessage,
    onDisconnect,
    ...(senderUrl === undefined ? {} : { sender: { url: senderUrl } }),
  } as unknown as chrome.runtime.Port
  return { onDisconnect, port, postMessage }
}

function otherApis() {
  return {
    sidePanel: { open: vi.fn(async () => {}), setPanelBehavior: vi.fn(async () => {}) },
    storage: {
      local: {
        get: vi.fn(async () => ({ dshInstallId: INSTALL_ID })),
        set: vi.fn(async () => {}),
      },
      session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
    },
    tabs: {
      get: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 1, title: 'Tab', url: 'https://example.com/' })),
      query: vi.fn(async () => [{ id: 1, windowId: 1, title: 'Tab', url: 'https://example.com/' }]),
      remove: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      sendMessage: vi.fn(async () => {}),
      onActivated: chromeEvent<[{ tabId: number; windowId: number }]>(),
      onUpdated: chromeEvent<[number, chrome.tabs.TabChangeInfo, chrome.tabs.Tab]>(),
      onReplaced: chromeEvent<[number, number]>(),
      onRemoved: chromeEvent<[number]>(),
    },
    webNavigation: {
      getAllFrames: vi.fn(async () => []),
      onCommitted: chromeEvent<[{ tabId: number; frameId: number }]>(),
    },
    scripting: { executeScript: vi.fn(async () => []) },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: chromeEvent<[number]>(),
      onRemoved: chromeEvent<[number]>(),
    },
  }
}

function mockChrome() {
  const onConnect = chromeEvent<[chrome.runtime.Port]>()
  const onStartup = chromeEvent<[]>()
  const onInstalled = chromeEvent<[chrome.runtime.InstalledDetails]>()
  vi.stubGlobal('chrome', {
    alarms: { create: vi.fn(), clear: vi.fn(async () => true), onAlarm: chromeEvent<[chrome.alarms.Alarm]>() },
    notifications: { create: vi.fn(async () => ''), clear: vi.fn(async () => true), onClicked: chromeEvent<[string]>() },
    runtime: {
      id: EXTENSION_ID,
      getURL: (path: string) => `chrome-extension://${EXTENSION_ID}/${path}`,
      getManifest: () => ({ version: '0.1.6' }),
      getPlatformInfo: vi.fn(async () => ({ os: 'win', arch: 'x86-64', nacl_arch: 'x86-64' })),
      onConnect,
      onStartup,
      onInstalled,
      onMessage: chromeEvent<[unknown, chrome.runtime.MessageSender, (response: unknown) => void]>(),
    },
    ...otherApis(),
  } as unknown as typeof chrome)
  return { onConnect, onStartup, onInstalled }
}

/** Routes discovery config, probe and resolve requests to canned answers. */
function stubFetch(resolve: () => Promise<Response>) {
  const calls: string[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.endsWith('/ext/profile/resolve')) return await resolve()
    return new Response(JSON.stringify({ wsUrl: MAIN_BRIDGE }), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('WebSocket', FakeWebSocket)
  return { calls, fetchMock }
}

const resolveOk = async (): Promise<Response> => new Response(JSON.stringify({
  protocolVersion: 1,
  profile: { name: 'work' },
  bridge: { url: PROFILE_BRIDGE },
}), { status: 200 })

afterEach(() => {
  vi.resetModules()
  vi.unstubAllGlobals()
  FakeWebSocket.instances = []
})

describe('background profile resolve', () => {
  it('panel with ?profile= connects to resolved profile bridge', async () => {
    const chromeMock = mockChrome()
    const { calls } = stubFetch(resolveOk)
    await import('../src/background/index.ts')

    const panel = panelPort(`${PANEL_URL}?profile=work`)
    chromeMock.onConnect.emit(panel.port)
    await vi.waitFor(() => { expect(FakeWebSocket.instances.length).toBeGreaterThan(0) })

    expect(FakeWebSocket.instances.at(-1)?.url).toBe(PROFILE_BRIDGE)
    expect(FakeWebSocket.instances.filter((socket) => socket.url.includes(':3080'))).toHaveLength(0)
    expect(calls.some((url) => url === 'http://127.0.0.1:3080/ext/profile/resolve')).toBe(true)
  })

  it('resolve failure falls back to main bridge and warns panel', async () => {
    const chromeMock = mockChrome()
    stubFetch(async () => new Response(null, { status: 503 }))
    await import('../src/background/index.ts')

    const panel = panelPort(`${PANEL_URL}?profile=work`)
    chromeMock.onConnect.emit(panel.port)
    // Two retries with a 500 ms pause each precede the fallback.
    await vi.waitFor(() => { expect(FakeWebSocket.instances.length).toBeGreaterThan(0) }, { timeout: RETRY_WAIT_MS })

    expect(FakeWebSocket.instances.at(-1)?.url).toBe(MAIN_BRIDGE)
    await vi.waitFor(() => {
      const warned = panel.postMessage.mock.calls.some(([message]) => {
        const status = message as { type?: string; profileWarning?: string }
        return status.type === 'status' && typeof status.profileWarning === 'string' && status.profileWarning.includes('503')
      })
      expect(warned).toBe(true)
    })
  })

  it('panel without hint keeps upstream flow', async () => {
    const chromeMock = mockChrome()
    const { calls } = stubFetch(resolveOk)
    await import('../src/background/index.ts')

    const panel = panelPort(PANEL_URL)
    chromeMock.onConnect.emit(panel.port)
    await vi.waitFor(() => { expect(FakeWebSocket.instances.length).toBeGreaterThan(0) })

    expect(FakeWebSocket.instances.at(-1)?.url).toBe(MAIN_BRIDGE)
    expect(calls.some((url) => url.endsWith('/ext/profile/resolve'))).toBe(false)
    const stored = vi.mocked(chrome.storage.local.set).mock.calls.flatMap(([items]) => Object.keys(items))
    expect(stored.some((key) => key.includes('Hint'))).toBe(false)
  })

  it('reload registered at boot', async () => {
    const chromeMock = mockChrome()
    stubFetch(resolveOk)
    await import('../src/background/index.ts')

    expect(chromeMock.onStartup.addListener).toHaveBeenCalledOnce()
    expect(chromeMock.onInstalled.addListener).toHaveBeenCalledOnce()
  })

  it('stale resolve after lease change is ignored', async () => {
    const chromeMock = mockChrome()
    const gate = {
      release: undefined as (() => void) | undefined,
      open(): void { this.release?.() },
    }
    const { calls } = stubFetch(async () => {
      await new Promise<void>((resolve) => { gate.release = resolve })
      return await resolveOk()
    })
    await import('../src/background/index.ts')

    const panel = panelPort(`${PANEL_URL}?profile=work`)
    chromeMock.onConnect.emit(panel.port)
    await vi.waitFor(() => { expect(calls.some((url) => url.endsWith('/ext/profile/resolve'))).toBe(true) })
    panel.onDisconnect.emit()
    gate.open()
    await new Promise((resolve) => { setTimeout(resolve, 30) })

    expect(FakeWebSocket.instances).toHaveLength(0)

    // A newer lease (second panel without hint) must also win over a late answer.
    gate.release = undefined
    const hinted = panelPort(`${PANEL_URL}?profile=work`)
    chromeMock.onConnect.emit(hinted.port)
    await vi.waitFor(() => { expect(gate.release).toBeDefined() })
    hinted.onDisconnect.emit()
    const plain = panelPort(PANEL_URL)
    chromeMock.onConnect.emit(plain.port)
    await vi.waitFor(() => { expect(FakeWebSocket.instances.some((socket) => socket.url === MAIN_BRIDGE)).toBe(true) })
    gate.open()
    await new Promise((resolve) => { setTimeout(resolve, 30) })

    expect(FakeWebSocket.instances.some((socket) => socket.url === PROFILE_BRIDGE)).toBe(false)
  })

  it('clears the profile warning when the next lease finds no bridge', async () => {
    const chromeMock = mockChrome()
    let healthy = true
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/ext/profile/resolve')) return new Response(null, { status: 400 })
      if (!healthy) throw new DOMException('offline', 'NetworkError')
      return new Response(JSON.stringify({ wsUrl: MAIN_BRIDGE }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('WebSocket', FakeWebSocket)
    await import('../src/background/index.ts')

    const hinted = panelPort(`${PANEL_URL}?profile=work`)
    chromeMock.onConnect.emit(hinted.port)
    await vi.waitFor(() => {
      const warned = hinted.postMessage.mock.calls.some(([m]) => typeof (m as { profileWarning?: string }).profileWarning === 'string')
      expect(warned).toBe(true)
    })
    hinted.onDisconnect.emit()
    healthy = false

    const plain = panelPort(PANEL_URL)
    chromeMock.onConnect.emit(plain.port)
    await vi.waitFor(() => {
      const statuses = plain.postMessage.mock.calls.map(([m]) => m as { type?: string; discovery?: string; profileWarning?: string })
      expect(statuses.some((m) => m.type === 'status' && m.discovery === 'not-found')).toBe(true)
    })
    const last = plain.postMessage.mock.calls.map(([m]) => m as { type?: string; profileWarning?: string }).filter((m) => m.type === 'status').at(-1)
    expect(last?.profileWarning).toBeUndefined()
  })

  it('resolved profile bridge skips probeBridge and opens WS directly', async () => {
    const chromeMock = mockChrome()
    const { calls } = stubFetch(resolveOk)
    await import('../src/background/index.ts')

    chromeMock.onConnect.emit(panelPort(`${PANEL_URL}?profile=work`).port)
    await vi.waitFor(() => { expect(FakeWebSocket.instances.some((socket) => socket.url === PROFILE_BRIDGE)).toBe(true) })

    // Profile listeners serve only the /ext/bridge upgrade: no HTTP probe to port 61001.
    expect(calls.some((url) => url.includes(':61001'))).toBe(false)
  })

  it('reconnect of a resolved profile bridge also skips probeBridge', async () => {
    const chromeMock = mockChrome()
    const { calls } = stubFetch(resolveOk)
    await import('../src/background/index.ts')

    chromeMock.onConnect.emit(panelPort(`${PANEL_URL}?profile=work`).port)
    await vi.waitFor(() => { expect(FakeWebSocket.instances.some((socket) => socket.url === PROFILE_BRIDGE)).toBe(true) })
    FakeWebSocket.instances[0]?.dispatchEvent(new Event('close'))

    await vi.waitFor(() => {
      expect(FakeWebSocket.instances.filter((socket) => socket.url === PROFILE_BRIDGE).length).toBeGreaterThan(1)
    }, { timeout: RETRY_WAIT_MS })
    expect(calls.some((url) => url.includes(':61001'))).toBe(false)
  })

  it('non-resolved loopback bridge still probes /ext/bridge-config', async () => {
    const chromeMock = mockChrome()
    const { calls } = stubFetch(resolveOk)
    await import('../src/background/index.ts')

    chromeMock.onConnect.emit(panelPort(PANEL_URL).port)
    await vi.waitFor(() => { expect(FakeWebSocket.instances.some((socket) => socket.url === MAIN_BRIDGE)).toBe(true) })

    expect(calls.some((url) => url === 'http://127.0.0.1:3080/ext/bridge-config')).toBe(true)
  })

  it('probe skip only applies to URLs that passed isLoopbackBridgeUrl', async () => {
    const chromeMock = mockChrome()
    const { calls } = stubFetch(async () => new Response(JSON.stringify({
      protocolVersion: 1,
      profile: { name: 'work' },
      bridge: { url: 'ws://evil.example.com:61001/ext/bridge' },
    }), { status: 200 }))
    await import('../src/background/index.ts')

    chromeMock.onConnect.emit(panelPort(`${PANEL_URL}?profile=work`).port)
    await vi.waitFor(() => { expect(FakeWebSocket.instances.length).toBeGreaterThan(0) })

    // Rejected resolve answer: fall back to the main bridge, which is still probed.
    expect(FakeWebSocket.instances.every((socket) => socket.url === MAIN_BRIDGE)).toBe(true)
    expect(calls.some((url) => url === 'http://127.0.0.1:3080/ext/bridge-config')).toBe(true)
    expect(calls.some((url) => url.includes('evil.example.com'))).toBe(false)
  })

  it('probe skip only applies to URLs that passed isLoopbackBridgeUrl (resolved wss URL is still probed)', async () => {
    const chromeMock = mockChrome()
    const { calls } = stubFetch(resolveOk)
    // The real resolve client rejects such an answer, so stub it to reach the guarded condition directly:
    // resolvedProfileBridgeUrl equals a URL that is local but not a loopback ws: bridge URL.
    const unvalidatedUrl = 'wss://127.0.0.1:61001/ext/bridge'
    vi.doMock('../src/background/profile-resolve.ts', async (importOriginal) => ({
      ...await importOriginal<typeof import('../src/background/profile-resolve.ts')>(),
      resolveProfileBridge: vi.fn(async () => ({ ok: true, bridgeUrl: unvalidatedUrl, profile: 'work' })),
    }))
    await import('../src/background/index.ts')

    chromeMock.onConnect.emit(panelPort(`${PANEL_URL}?profile=work`).port)
    await vi.waitFor(() => { expect(calls.some((url) => url === 'https://127.0.0.1:61001/ext/bridge-config')).toBe(true) })
    vi.doUnmock('../src/background/profile-resolve.ts')
  })

  it.todo('user-opened browser with external lock: resolve returns 409 and panel shows guidance')
})
