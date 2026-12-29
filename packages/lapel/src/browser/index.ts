import { Effect, type Schema } from "effect"
import type * as Action from "../action.ts"
import * as Binding from "../binding.ts"
import { type Capability, isCapability, supports } from "../capability.ts"
import { lookupShortcut } from "../chrome/popup.ts"
import type { MenuPlan } from "../plan.ts"
import type { CommandProps } from "../registration.ts"
import { type Declare, make, omit, PlanError, Registry, Resource, validId } from "../resource.ts"

export { ContentScript, type ContentScriptProps } from "../chrome/script.ts"
export type { CommandProps } from "../registration.ts"

type CommandAction = (
  Resource<Action.Reference> | (Action.Reference & { readonly owner: Resource<void> })
) & {
  readonly rpc: { readonly payloadSchema: Schema.Codec<void, unknown> }
}

function commandTarget(action: CommandAction) {
  return "owner" in action ? Effect.as(action.owner, action) : action
}

export const Command = (name: string, props: CommandProps, action: CommandAction) => {
  const command = make(
    "Browser.Command",
    name,
    Effect.gen(function* () {
      const graph = yield* Registry
      if (!validId(name)) {
        return yield* new PlanError({ message: `Invalid command name: ${name}` })
      }
      const target = yield* commandTarget(action)
      const route = { name, action: target.id, file: target.file }
      yield* Binding.link(name, "invoke", target.id, ["activeTab", "scripting"])
      graph.commands.set(name, { route, props })
      return { name }
    }),
  )

  return Object.assign(command, {
    shortcut: Binding.define(`Command/${name}/shortcut`, {
      hosts: ["popup", "newtab"],
      owner: command,
      run: () => lookupShortcut(name),
    }),
  })
}

export const document = Binding.handle<"content", Document>(() => ({
  id: "Document",
  hosts: ["content"],
  get: () => globalThis.document,
}))

export type ContextMenuProps = Pick<MenuPlan, "title" | "contexts" | "frame">

export const ContextMenu = (
  name: string,
  { title, contexts, frame }: ContextMenuProps,
  action: CommandAction,
) =>
  make(
    "Browser.ContextMenu",
    name,
    Effect.gen(function* () {
      if (
        !validId(name) ||
        !title.trim() ||
        !contexts.length ||
        new Set(contexts).size !== contexts.length ||
        contexts.some((context) => !["page", "frame", "selection"].includes(context)) ||
        (frame !== undefined && frame !== "top")
      ) {
        return yield* new PlanError({ message: `Invalid context menu: ${name}` })
      }
      const graph = yield* Registry
      const target = yield* commandTarget(action)
      yield* Binding.link(name, "invoke", target.id, ["activeTab", "scripting", "contextMenus"])
      graph.menus.set(name, {
        name,
        title,
        contexts,
        ...(frame && { frame }),
        action: target.id,
        file: target.file,
      })
      return { name }
    }),
  )

export { ActionDefect, TransportError } from "../browser/dispatch.ts"
export { Capability } from "../capability.ts"
export { ComputeWorker, type ComputeWorkerProps } from "../compute.ts"
export { lazy, LazyModuleError } from "../lazy.ts"
export { Clipboard, ClipboardError } from "../chrome/clipboard.ts"
export { navigation, type PageNavigation } from "../chrome/navigation.ts"
export { type PanelImplementation, Popup, type PopupProps } from "../chrome/panel.ts"
export { closePopup, openShortcuts, PopupError } from "../chrome/popup.ts"
export type {
  DocumentEditor,
  DocumentOptions,
  DocumentSession,
  DocumentState,
  StorageDocument,
} from "../chrome/document.ts"
export type { PreferencesSession, PreferencesState } from "../chrome/preferences.ts"
export type {
  StorageArea,
  StorageChanges,
  StorageCollectionOptions,
  StorageField,
  StorageFields,
  StoragePatch,
  StorageRecordOptions,
  StorageSnapshot,
} from "../chrome/storage.ts"
export { Storage, StorageError, type StorageOptions } from "../chrome/storage.ts"
export { ContentUI, type ContentUISession } from "../chrome/ui.ts"

/** Resolve only the selected branch, before registering resources or loading their entries. */
export const matchCapability = <A, B>(
  capability: Capability,
  branches: { readonly supported: Declare<A>; readonly unsupported: Declare<B> },
): Declare<A | B> =>
  Registry.use((graph): Declare<A | B> => {
    const { target } = graph
    if (!isCapability(capability))
      return Effect.fail(
        new PlanError({
          message: `Unknown browser capability: ${capability}`,
          details: { code: "LAPEL_UNKNOWN_CAPABILITY", target: target.name, capability },
        }),
      )
    if (supports(target, capability)) return branches.supported
    omit(
      graph,
      capability,
      branches.supported instanceof Resource ? branches.supported.id : undefined,
    )
    return branches.unsupported
  })

export function whenSupported<A>(
  capability: Capability,
  declaration: Declare<A>,
): Declare<A | undefined>
export function whenSupported<H extends Binding.Host, A, P>(
  capability: Capability,
  binding: Binding.Handle<H, A, P>,
): Binding.Handle<H, A | undefined, P | undefined>
export function whenSupported(
  capability: Capability,
  value: Declare<unknown> | Binding.Handle<never, unknown>,
) {
  return Binding.isHandle(value)
    ? Binding.optional(capability, value)
    : matchCapability(capability, { supported: value, unsupported: Effect.succeed(undefined) })
}
