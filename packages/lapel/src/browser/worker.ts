import { Effect } from "effect"
import type { CommandPlan, MenuPlan } from "../plan.ts"
import { type DirectInvocation, dispatchContent } from "./dispatch.ts"
import { api, menus as menuApi, removeMenus } from "./platform.ts"

// Menu entries survive both service worker and event page restarts.
const replaceMenus = (menus: readonly MenuPlan[]) =>
  Effect.gen(function* () {
    yield* removeMenus()
    for (const { name, title, contexts } of menus) {
      yield* Effect.callback<void, string>((resume) => {
        menuApi().create({ id: name, title, contexts: [...contexts] }, () => {
          const error = api().runtime.lastError
          resume(error ? Effect.fail(error.message ?? `Creating ${name} failed`) : Effect.void)
        })
      })
    }
  })

function invoke(
  route: CommandPlan,
  tabId: number | undefined,
  frameId: number,
  direct?: DirectInvocation,
) {
  const badge = (text: string) =>
    tabId === undefined || tabId < 0
      ? Effect.void
      : Effect.tryPromise(() => api().action.setBadgeText({ tabId, text })).pipe(
          Effect.catch(() => Effect.logError("Could not update action badge", route.name)),
        )
  Effect.runFork(
    dispatchContent(tabId, route, null, frameId, direct).pipe(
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
  direct?: DirectInvocation,
): void {
  if (commands.length) {
    const routes = new Map(commands.map((command) => [command.name, command]))
    api().commands.onCommand.addListener((name, tab) => {
      const route = routes.get(name)
      if (route) invoke(route, tab?.id, 0, direct)
    })
  }
  if (menus.length) {
    const routes = new Map(menus.map((menu) => [menu.name, menu]))
    api().runtime.onInstalled.addListener(() => {
      Effect.runFork(
        replaceMenus(menus).pipe(
          Effect.catchCause((cause) => Effect.logError("Menu installation failed", cause)),
        ),
      )
    })
    menuApi().onClicked.addListener((info, tab) => {
      if (typeof info.menuItemId !== "string") return
      const route = routes.get(info.menuItemId)
      if (!route) return
      // A frame URL with no usable frame ID is never permission to run in the parent.
      const inFrame =
        info.frameUrl !== undefined ||
        (route.contexts.length === 1 && route.contexts[0] === "frame")
      invoke(route, tab?.id, info.frameId ?? (inFrame ? -1 : 0), direct)
    })
  }
}
