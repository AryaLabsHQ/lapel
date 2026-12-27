import { Effect } from "effect"
import type { Menus, WebExtension } from "../browser/platform.ts"
import type { TargetName } from "../target.ts"

declare const chrome: WebExtension & {
  contextMenus: Menus & { removeAll(callback: () => void): void }
  tabs: { create(options: { url: string }): Promise<unknown> }
}

export const target: TargetName = "chrome"
export const api = (): WebExtension => chrome
export const menus = (): Menus => chrome.contextMenus
export const onMenuSetup = (install: () => void) => chrome.runtime.onInstalled.addListener(install)
export const openShortcutSettings = () =>
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" })

// Chrome 106 supports the callback form. Consume lastError inside the callback.
export const removeMenus = () =>
  Effect.callback<void, string>((resume) => {
    chrome.contextMenus.removeAll(() => {
      const error = chrome.runtime.lastError
      resume(error ? Effect.fail(error.message ?? "Removing menus failed") : Effect.void)
    })
  })
