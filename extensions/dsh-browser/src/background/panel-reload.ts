/**
 * Reload side-panel tabs that were opened with `?profile=`.
 *
 * Why: dsh starts a profile browser with the panel URL on the command line, and
 * Chromium can load that URL before the extension is registered, leaving the
 * tab on an error page. Once the extension is up (browser start, install or
 * update) reloading those tabs makes them load the panel for real. Only this
 * extension's own panel tabs that carry a profile hint are touched, and this
 * module never opens a tab.
 *
 * @module
 */

import { profileHintFromUrl } from './profile-resolve.ts'

/** Install reasons that need a reload; browser and shared-module updates do not. */
const RELOAD_REASONS: ReadonlySet<string> = new Set(['install', 'update'])

/** Tab operations the reload needs; no `create` on purpose. */
export interface PanelReloadDeps {
  query(info: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]>
  reload(tabId: number): Promise<void>
  /** `chrome.runtime.getURL('panel/index.html')` */
  panelBaseUrl: string
}

function hintedUrl(url: string | undefined, panelBaseUrl: string): boolean {
  if (url === undefined) return false
  let base: URL
  try {
    base = new URL(panelBaseUrl)
  } catch {
    return false
  }
  return profileHintFromUrl(url, base.hostname) !== undefined
}

/**
 * Whether a tab is this extension's panel with a valid profile hint.
 *
 * @param tab - tab with `url` and/or `pendingUrl`.
 * @param panelBaseUrl - the panel page URL without query.
 * @returns `true` when either URL is the hinted own panel.
 */
export function isHintedPanelTab(tab: Pick<chrome.tabs.Tab, 'url' | 'pendingUrl'>, panelBaseUrl: string): boolean {
  return hintedUrl(tab.url, panelBaseUrl) || hintedUrl(tab.pendingUrl, panelBaseUrl)
}

/**
 * Reload every hinted panel tab.
 *
 * @param deps - tab query and reload.
 * @returns how many tabs were reloaded.
 */
export async function reloadHintedPanelTabs(deps: PanelReloadDeps): Promise<number> {
  const tabs = await deps.query({})
  let reloaded = 0
  for (const tab of tabs) {
    if (tab.id === undefined || !isHintedPanelTab(tab, deps.panelBaseUrl)) continue
    try {
      await deps.reload(tab.id)
      reloaded += 1
    } catch {
      // A tab that closed meanwhile is not an error.
    }
  }
  return reloaded
}

/**
 * Reload hinted panel tabs on browser start and on install or update.
 *
 * @param events - `chrome.runtime.onStartup` and `onInstalled`.
 * @param deps - tab operations.
 * @returns a disposer removing both listeners.
 */
export function registerPanelReload(
  events: {
    onStartup: chrome.events.Event<() => void>
    onInstalled: chrome.events.Event<(details: chrome.runtime.InstalledDetails) => void>
  },
  deps: PanelReloadDeps,
): () => void {
  const run = (): void => {
    void reloadHintedPanelTabs(deps).catch(() => undefined)
  }
  const onInstalled = (details: chrome.runtime.InstalledDetails): void => {
    if (RELOAD_REASONS.has(details.reason)) run()
  }
  events.onStartup.addListener(run)
  events.onInstalled.addListener(onInstalled)
  return () => {
    events.onStartup.removeListener(run)
    events.onInstalled.removeListener(onInstalled)
  }
}
