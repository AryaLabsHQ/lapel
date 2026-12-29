import { Data, Effect, type Scope } from "effect"
import type { Contract } from "../action.ts"
import { Bindings, define, discover } from "../binding.ts"
import { invokeRemote } from "../browser/invoke.ts"
import { api, openShortcutSettings } from "../browser/platform.ts"
import { make, PlanError, Registry, validId } from "../resource.ts"

export type Mount = (root: HTMLElement) => Effect.Effect<void, unknown, Scope.Scope>
export type PopupSetup = Effect.Effect<Mount, never, Bindings>

export const Popup = (
  id: string,
  props: { readonly title: string; readonly entry: string },
  setup: PopupSetup,
) => {
  const panel = make(
    "Browser.Popup",
    id,
    Effect.gen(function* () {
      const graph = yield* Registry
      if (!validId(id) || !props.title.trim())
        return yield* new PlanError({ message: `Invalid popup: ${id}` })
      if (graph.popups.size)
        return yield* new PlanError({ message: "Only one popup can own the toolbar action" })
      const bindings = yield* discover(id, "popup", setup)
      graph.popups.set(id, {
        id,
        entry: props.entry,
        title: props.title,
        declaration: panel,
        bindings,
      })
    }),
  )
  return Object.assign(panel, { setup })
}

export class PopupError extends Data.TaggedError("PopupError")<{
  readonly operation: "shortcut" | "openShortcuts"
  readonly cause: unknown
}> {}

export const lookupShortcut = (name: string) =>
  Effect.tryPromise({
    try: async () =>
      (await api().commands.getAll()).find((command) => command.name === name)?.shortcut ||
      undefined,
    catch: (cause) => new PopupError({ operation: "shortcut", cause }),
  })
export const shortcut = define("Popup/shortcut", {
  hosts: ["popup", "newtab"],
  run: lookupShortcut,
})

export const openShortcuts = define("Popup/openShortcuts", {
  hosts: ["popup", "newtab"],
  requires: "openShortcuts",
  run: () =>
    Effect.tryPromise({
      try: openShortcutSettings,
      catch: (cause) => new PopupError({ operation: "openShortcuts", cause }),
    }).pipe(Effect.asVoid),
})

export const closePopup = define("Popup/close", {
  hosts: ["popup"],
  run: () => Effect.sync(() => window.close()),
})

export const client = <P, S, E>({ id: action, file, rpc, owner }: Contract<P, S, E>) =>
  Bindings.use((access) => {
    return define(`Client/${action}`, {
      owner,
      hosts: ["popup"],
      permissions: ["activeTab", "scripting"],
      run: (payload: P) =>
        invokeRemote(rpc, file, access.mode === "live" ? access.tab : undefined, payload),
    })
  })
