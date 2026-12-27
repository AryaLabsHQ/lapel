import { Effect } from "effect"
import type { Menus, WebExtension } from "../browser/platform.ts"
import type { TargetName } from "../target.ts"

declare const browser: WebExtension & {
  menus: Menus & { removeAll(): Promise<void> }
  commands: { openShortcutSettings(): Promise<void> }
}

export const target: TargetName = "firefox"
export const api = (): WebExtension => browser
export const menus = (): Menus => browser.menus
export const onMenuSetup = (install: () => void) => browser.runtime.onInstalled.addListener(install)
export const openShortcutSettings = () => browser.commands.openShortcutSettings()
export const removeMenus = () => Effect.tryPromise(() => browser.menus.removeAll())
