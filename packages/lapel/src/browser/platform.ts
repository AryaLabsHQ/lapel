import type { MenuContext } from "../plan.ts"

// Bun substitutes the selected runtime. Unbundled tests default to Chrome.
export {
  api,
  menus,
  onMenuSetup,
  openShortcutSettings,
  removeMenus,
  target,
} from "../chrome/runtime.ts"

type Tab = { id?: number }
type Event<Args extends unknown[], Result = void> = {
  addListener(listener: (...args: Args) => Result): void
}

/** Only the WebExtension APIs used by Lapel. Consumers need no global browser declarations. */
export interface WebExtension {
  readonly extension?: { readonly inIncognitoContext: boolean }
  runtime: {
    id: string
    lastError?: { message?: string }
    onInstalled: Event<[]>
    onMessage: Event<
      [message: unknown, sender: { id?: string }, respond: (reply: unknown) => void],
      boolean | undefined
    >
  }
  commands: {
    getAll(): Promise<{ name?: string; shortcut?: string }[]>
    onCommand: Event<[name: string, tab?: Tab]>
  }
  action: { setBadgeText(details: { tabId: number; text: string }): Promise<void> }
  scripting: {
    executeScript(injection: {
      target: { tabId: number; frameIds: number[] }
      files: string[]
      world: "ISOLATED"
    }): Promise<{ frameId: number; documentId?: string; error?: unknown; result?: unknown }[]>
  }
  tabs: {
    query(options: { active: true; currentWindow: true }): Promise<Tab[]>
    sendMessage(tab: number, message: unknown, options: { documentId: string }): Promise<unknown>
  }
  storage: Record<
    "local" | "sync",
    {
      get(keys: string | string[] | null): Promise<Record<string, unknown>>
      set(items: Record<string, unknown>): Promise<void>
      remove(keys: string[]): Promise<void>
    }
  > & {
    onChanged: Event<
      [changes: Readonly<Record<string, { readonly newValue?: unknown }>>, area: string]
    > & {
      removeListener(
        listener: (
          changes: Readonly<Record<string, { readonly newValue?: unknown }>>,
          area: string,
        ) => void,
      ): void
    }
  }
}

export interface Menus {
  create(
    item: { id: string; title: string; contexts: MenuContext[] },
    callback: () => void,
  ): string | number
  onClicked: Event<
    [info: { menuItemId: string | number; frameId?: number; frameUrl?: string }, tab?: Tab]
  >
}
