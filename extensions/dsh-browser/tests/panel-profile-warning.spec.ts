// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiscoveryStatus, PanelApi } from '../src/panel/api.ts'
import type { BridgeState } from '../src/background/bridge.ts'
import { getUiLocale } from '../src/i18n.ts'
import { PANEL_COPY } from '../src/panel/strings.ts'

let panelApi: PanelApi

vi.mock('../src/panel/api.ts', () => ({
  connectPanel: (): PanelApi => panelApi,
}))

import { App } from '../src/panel/App.tsx'

const copy = PANEL_COPY[getUiLocale()]
const BRIDGE_ADDRESS = 'ws://127.0.0.1:3080/ext/bridge'

type StatusListener = (state: BridgeState, caps: null, discovery: DiscoveryStatus, address?: string, profileWarning?: string) => void
let onStatus: StatusListener | undefined

function fakePanelApi(): PanelApi {
  const unsubscribe = (): void => {}
  return {
    rpc: vi.fn(async () => ({ items: [], events: [] })) as unknown as PanelApi['rpc'],
    respond: vi.fn(async () => undefined),
    onStatus: vi.fn((callback) => { onStatus = callback; return unsubscribe }),
    onEvent: vi.fn(() => unsubscribe),
    onApprovalRequest: vi.fn(() => unsubscribe),
    onApprovalResolved: vi.fn(() => unsubscribe),
    onTabAffinity: vi.fn(() => unsubscribe),
    onSelection: vi.fn(() => unsubscribe),
    onSessionResumeHint: vi.fn(() => unsubscribe),
    respondToApproval: vi.fn(async () => {}),
    resolveTabAffinity: vi.fn(async () => {}),
    rebindTabAffinity: vi.fn(async () => {}),
    returnToControlledTab: vi.fn(async () => {}),
    clearSelection: vi.fn(async () => {}),
    registerWindow: vi.fn(async () => {}),
    setActiveSession: vi.fn(async () => {}),
    updateSettings: vi.fn(async () => {}),
    onDevToolsStatus: vi.fn(() => unsubscribe),
    detachDevTools: vi.fn(async () => undefined),
    requestStatus: vi.fn(async () => {}),
    startDiscovery: vi.fn(async () => []),
    cancelDiscovery: vi.fn(async () => {}),
    onDiscoveryProgress: vi.fn(() => unsubscribe),
  }
}

describe('profile warning', () => {
  let root: Root

  beforeEach(() => {
    document.body.innerHTML = '<div id="root"></div>'
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    HTMLElement.prototype.scrollTo = vi.fn()
    vi.stubGlobal('chrome', {
      storage: { local: { get: vi.fn(async () => ({ dshSettings: {} })) } },
      windows: { getCurrent: vi.fn(async () => ({ id: 1 })) },
      runtime: {
        getManifest: () => ({ version: '0.1.6' }),
        getURL: (path: string) => `chrome-extension://test/${path}`,
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('offline', 'NetworkError') }))
    panelApi = fakePanelApi()
    root = createRoot(document.querySelector('#root')!)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    onStatus = undefined
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function renderApp(): Promise<void> {
    await act(async () => { root.render(createElement(App)) })
  }

  it('panel renders profile warning', async () => {
    await renderApp()
    await act(async () => { onStatus?.('connected', null, 'idle', BRIDGE_ADDRESS, 'HTTP 503') })

    const warning = document.querySelector('.profile-warning[role=alert]')
    expect(warning).not.toBeNull()
    expect(warning?.textContent).toBe(copy.profileWarning('HTTP 503'))
  })

  it('panel hides profile warning when absent', async () => {
    await renderApp()
    await act(async () => { onStatus?.('connected', null, 'idle', BRIDGE_ADDRESS, 'HTTP 503') })
    expect(document.querySelector('.profile-warning')).not.toBeNull()

    await act(async () => { onStatus?.('connected', null, 'idle', BRIDGE_ADDRESS) })

    expect(document.querySelector('.profile-warning')).toBeNull()
  })
})
