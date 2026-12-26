import { Effect } from "effect"
import type { Menus, WebExtension } from "../browser/platform.ts"
import type { TargetName } from "../target.ts"

declare const browser: WebExtension & {
  contextMenus: Menus & { removeAll(): Promise<void> }
}

export const target: TargetName = "safari"
export const api = (): WebExtension => browser
export const menus = (): Menus => browser.contextMenus
export const removeMenus = () => Effect.tryPromise(() => browser.contextMenus.removeAll())

// Required uses fail planning. Never open another browser's settings URL.
export const openShortcutSettings = () =>
  Promise.reject(new Error("Safari cannot open extension shortcut settings"))
