// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'
import {
  isHintedPanelTab,
  registerPanelReload,
  reloadHintedPanelTabs,
  type PanelReloadDeps,
} from '../src/background/panel-reload.ts'

const BASE = `chrome-extension://${'a'.repeat(32)}/panel/index.html`

function tab(id: number, fields: { url?: string; pendingUrl?: string }): chrome.tabs.Tab {
  return { id, ...fields } as chrome.tabs.Tab
}

function makeDeps(tabs: chrome.tabs.Tab[]) {
  const query = vi.fn(async (_info: chrome.tabs.QueryInfo) => tabs)
  const reload = vi.fn(async (_tabId: number) => undefined)
  const deps: PanelReloadDeps = { query, reload, panelBaseUrl: BASE }
  return { deps, query, reload }
}

function fakeEvent<T extends (...args: never[]) => void>() {
  const listeners: T[] = []
  const event = {
    addListener: vi.fn((listener: T) => { listeners.push(listener) }),
    removeListener: vi.fn((listener: T) => {
      const index = listeners.indexOf(listener)
      if (index >= 0) listeners.splice(index, 1)
    }),
  }
  return { event: event as unknown as chrome.events.Event<T>, listeners, raw: event }
}

describe('panel reload', () => {
  it('reloads only own panel tabs with profile hint', async () => {
    const { deps, reload } = makeDeps([
      tab(1, { url: `${BASE}?profile=work` }),
      tab(2, { pendingUrl: `${BASE}?profile=home` }),
      tab(3, { url: BASE }),
      tab(4, { url: 'https://example.test/panel/index.html?profile=work' }),
      tab(5, { url: `chrome-extension://${'b'.repeat(32)}/panel/index.html?profile=work` }),
      tab(6, { url: `${BASE}?profile=../x` }),
    ])
    const count = await reloadHintedPanelTabs(deps)
    expect(count).toBe(2)
    expect(reload).toHaveBeenCalledTimes(2)
    expect(reload.mock.calls.map(([id]) => id).sort()).toEqual([1, 2])
  })

  it('classifies tabs by url or pendingUrl', () => {
    expect(isHintedPanelTab({ url: `${BASE}?profile=work` }, BASE)).toBe(true)
    expect(isHintedPanelTab({ pendingUrl: `${BASE}?profile=work` }, BASE)).toBe(true)
    expect(isHintedPanelTab({ url: BASE }, BASE)).toBe(false)
    expect(isHintedPanelTab({}, BASE)).toBe(false)
    expect(isHintedPanelTab({ url: 'chrome-error://chromewebdata/' }, BASE)).toBe(false)
  })

  it('never opens tabs', async () => {
    const { deps, query, reload } = makeDeps([tab(1, { url: `${BASE}?profile=work` })])
    expect(Object.keys(deps).sort()).toEqual(['panelBaseUrl', 'query', 'reload'])
    await reloadHintedPanelTabs(deps)
    expect(query).toHaveBeenCalledTimes(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('registers onStartup and onInstalled and disposes', () => {
    const { deps } = makeDeps([])
    const startup = fakeEvent<() => void>()
    const installed = fakeEvent<(details: chrome.runtime.InstalledDetails) => void>()
    const dispose = registerPanelReload({ onStartup: startup.event, onInstalled: installed.event }, deps)
    expect(startup.raw.addListener).toHaveBeenCalledTimes(1)
    expect(installed.raw.addListener).toHaveBeenCalledTimes(1)
    dispose()
    expect(startup.raw.removeListener).toHaveBeenCalledTimes(1)
    expect(installed.raw.removeListener).toHaveBeenCalledTimes(1)
    expect(startup.listeners).toHaveLength(0)
    expect(installed.listeners).toHaveLength(0)
  })

  it('reloads on startup', async () => {
    const { deps, query } = makeDeps([])
    const startup = fakeEvent<() => void>()
    const installed = fakeEvent<(details: chrome.runtime.InstalledDetails) => void>()
    registerPanelReload({ onStartup: startup.event, onInstalled: installed.event }, deps)
    startup.listeners[0]!()
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1))
  })

  it('reloads on install and update only', async () => {
    const { deps, query } = makeDeps([])
    const startup = fakeEvent<() => void>()
    const installed = fakeEvent<(details: chrome.runtime.InstalledDetails) => void>()
    registerPanelReload({ onStartup: startup.event, onInstalled: installed.event }, deps)
    const fire = installed.listeners[0]!
    fire({ reason: 'install' as chrome.runtime.OnInstalledReason })
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1))
    fire({ reason: 'update' as chrome.runtime.OnInstalledReason })
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2))
    fire({ reason: 'chrome_update' as chrome.runtime.OnInstalledReason })
    fire({ reason: 'shared_module_update' as chrome.runtime.OnInstalledReason })
    await Promise.resolve()
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('survives reload failures', async () => {
    const { deps, reload } = makeDeps([tab(1, { url: `${BASE}?profile=a` }), tab(2, { url: `${BASE}?profile=b` })])
    reload.mockRejectedValueOnce('gone')
    expect(await reloadHintedPanelTabs(deps)).toBe(1)
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it.todo('user-opened browser: side panel without ?profile= binds by installId')
})
