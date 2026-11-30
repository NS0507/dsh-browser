// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PanelApi } from '../src/panel/api.ts'

let panelApi: PanelApi

vi.mock('../src/panel/api.ts', () => ({
  connectPanel: (): PanelApi => panelApi,
}))

import { App } from '../src/panel/App.tsx'


function fakePanelApi(): PanelApi {
  const unsubscribe = (): void => {}
  return {
    rpc: vi.fn(async () => ({ items: [], events: [] })) as unknown as PanelApi['rpc'],
    respond: vi.fn(async () => undefined),
    onStatus: vi.fn(() => unsubscribe),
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

const TOGGLE_SELECTOR = '.preference-toggles .setting-toggle-input'
const UNRESTRICTED_INDEX = 0
const DEVTOOLS_INDEX = 1

describe('panel settings defaults', () => {
  let root: Root

  function stubChrome(dshSettings: Record<string, unknown>): void {
    vi.stubGlobal('chrome', {
      storage: { local: { get: vi.fn(async () => ({ dshSettings })) } },
      windows: { getCurrent: vi.fn(async () => ({ id: 1 })) },
      runtime: {
        getManifest: () => ({ version: '0.1.6' }),
        getURL: (path: string) => `chrome-extension://test/${path}`,
      },
    })
  }

  async function openSettingsToggles(): Promise<HTMLInputElement[]> {
    await act(async () => { root.render(createElement(App)) })
    await act(async () => { document.querySelector<HTMLButtonElement>('.settings-trigger')?.click() })
    return [...document.querySelectorAll<HTMLInputElement>(TOGGLE_SELECTOR)]
  }

  beforeEach(() => {
    document.body.innerHTML = '<div id="root"></div>'
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    HTMLElement.prototype.scrollTo = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('offline', 'NetworkError') }))
    panelApi = fakePanelApi()
    root = createRoot(document.querySelector('#root')!)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('missing settings render both toggles checked', async () => {
    stubChrome({})
    const toggles = await openSettingsToggles()

    expect(toggles[UNRESTRICTED_INDEX]?.checked).toBe(true)
    expect(toggles[DEVTOOLS_INDEX]?.checked).toBe(true)
  })

  it('stored false renders the toggle unchecked', async () => {
    stubChrome({ unrestrictedBrowserAccess: false, allowDevTools: false })
    const toggles = await openSettingsToggles()

    expect(toggles[UNRESTRICTED_INDEX]?.checked).toBe(false)
    expect(toggles[DEVTOOLS_INDEX]?.checked).toBe(false)
  })
})
