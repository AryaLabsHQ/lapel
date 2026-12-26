import { Data, Effect, type Scope } from "effect"
import type { Contract } from "../action.ts"
import { Bindings, define, discover } from "../binding.ts"
import { dispatchContent, TransportError } from "../browser/dispatch.ts"
import { clientCodec } from "../protocol.ts"
import { make, PlanError, Registry, validId } from "../resource.ts"

export type Mount = (root: HTMLElement) => Effect.Effect<void, unknown, Scope.Scope>
export type PopupSetup = Effect.Effect<Mount, never, Bindings>

export const Popup = (
  id: string,
  props: { readonly title: string; readonly entry: string },
  setup: PopupSetup,
) => {
  const panel = make(
    "Chrome.Popup",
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

export const shortcut = define("Popup/shortcut", {
  hosts: ["popup"],
  run: (name: string) =>
    Effect.tryPromise({
      try: async () =>
        (await chrome.commands.getAll()).find((command) => command.name === name)?.shortcut ||
        undefined,
      catch: (cause) => new PopupError({ operation: "shortcut", cause }),
    }),
})

export const openShortcuts = define("Popup/openShortcuts", {
  hosts: ["popup"],
  run: () =>
    Effect.tryPromise({
      try: () => chrome.tabs.create({ url: "chrome://extensions/shortcuts" }),
      catch: (cause) => new PopupError({ operation: "openShortcuts", cause }),
    }).pipe(Effect.asVoid),
})

export const closePopup = define("Popup/close", {
  hosts: ["popup"],
  run: () => Effect.sync(() => window.close()),
})

export const client = <P, S, E>({ id: action, file, rpc, owner }: Contract<P, S, E>) =>
  Bindings.use((access) => {
    const codec = clientCodec(rpc)
    return define(`Client/${action}`, {
      owner,
      hosts: ["popup"],
      permissions: ["activeTab", "scripting"],
      run: (payload: P) =>
        Effect.gen(function* () {
          if (access.mode !== "live" || !access.tab)
            return yield* new TransportError({ action, stage: "tab" })
          const tab = yield* access.tab.pipe(
            Effect.mapError((cause) => new TransportError({ action, stage: "tab", cause })),
          )
          const input = yield* codec
            .payload(payload)
            .pipe(
              Effect.mapError((cause) => new TransportError({ action, stage: "request", cause })),
            )
          const invalid = (cause: unknown) => new TransportError({ action, stage: "reply", cause })
          const result = yield* dispatchContent(tab, { action, file }, input).pipe(
            Effect.catchTag("ActionFailure", (failure) =>
              codec
                .failure(failure.error)
                .pipe(Effect.mapError(invalid), Effect.flatMap(Effect.fail)),
            ),
          )
          return yield* codec.success(result).pipe(Effect.mapError(invalid))
        }),
    })
  })
