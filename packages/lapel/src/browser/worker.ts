import { Effect } from "effect"
import type { CommandPlan, MenuPlan } from "../plan.ts"
import { dispatchContent } from "./dispatch.ts"

// Chrome persists menu entries across service worker restarts. Replace them on install/update only.
const replaceMenus = (menus: readonly MenuPlan[]) =>
  Effect.gen(function* () {
    yield* Effect.callback<void, string>((resume) => {
      chrome.contextMenus.removeAll(() => {
        const error = chrome.runtime.lastError
        resume(error ? Effect.fail(error.message ?? "Removing menus failed") : Effect.void)
      })
    })
    for (const { name, title, contexts } of menus) {
      yield* Effect.callback<void, string>((resume) => {
        chrome.contextMenus.create({ id: name, title, contexts: [...contexts] }, () => {
          const error = chrome.runtime.lastError
          resume(error ? Effect.fail(error.message ?? `Creating ${name} failed`) : Effect.void)
        })
      })
    }
  })

function invoke(route: CommandPlan, tabId: number | undefined, frameId: number) {
  const badge = (text: string) =>
    tabId === undefined || tabId < 0
      ? Effect.void
      : Effect.tryPromise(() => chrome.action.setBadgeText({ tabId, text })).pipe(
          Effect.catch(() => Effect.logError("Could not update action badge", route.name)),
        )
  Effect.runFork(
    dispatchContent(tabId, route, null, frameId).pipe(
      Effect.matchEffect({
        onSuccess: () => badge(""),
        onFailure: (error) =>
          Effect.andThen(
            Effect.logError("Action failed", {
              route: route.name,
              action: error.action,
              reason: error._tag === "TransportError" ? error.stage : error._tag,
            }),
            badge("!"),
          ),
      }),
    ),
  )
}

export function installWorker(
  commands: readonly CommandPlan[],
  menus: readonly MenuPlan[] = [],
): void {
  if (commands.length) {
    const routes = new Map(commands.map((command) => [command.name, command]))
    chrome.commands.onCommand.addListener((name, tab) => {
      const route = routes.get(name)
      if (route) invoke(route, tab?.id, 0)
    })
  }
  if (menus.length) {
    const routes = new Map(menus.map((menu) => [menu.name, menu]))
    chrome.runtime.onInstalled.addListener(() => {
      Effect.runFork(
        replaceMenus(menus).pipe(
          Effect.catchCause((cause) => Effect.logError("Menu installation failed", cause)),
        ),
      )
    })
    chrome.contextMenus.onClicked.addListener((info, tab) => {
      if (typeof info.menuItemId !== "string") return
      const route = routes.get(info.menuItemId)
      if (!route) return
      // A frame URL with no usable frame ID is never permission to run in the parent.
      const inFrame =
        info.frameUrl !== undefined ||
        (route.contexts.length === 1 && route.contexts[0] === "frame")
      invoke(route, tab?.id, info.frameId ?? (inFrame ? -1 : 0))
    })
  }
}
