import { Effect, type Schema } from "effect"
import type * as Action from "../action.ts"
import * as Binding from "../binding.ts"
import type { MenuPlan } from "../plan.ts"
import { make, PlanError, Registry, type Resource, validId } from "../resource.ts"
import type { CommandProps } from "./manifest.ts"

import { lookupShortcut } from "./popup.ts"

export type { CommandProps } from "./manifest.ts"

export { type ContentScriptProps, tableScript as ContentScript } from "./script.ts"

type CommandAction = (
  | Resource<Action.Reference>
  | (Action.Reference & { readonly owner: Resource<void> })
) & {
  readonly rpc: { readonly payloadSchema: Schema.Codec<void, unknown> }
}

function commandTarget(action: CommandAction) {
  return "owner" in action ? Effect.as(action.owner, action) : action
}

export const Command = (name: string, props: CommandProps, action: CommandAction) => {
  const command = make(
    "Chrome.Command",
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
      hosts: ["popup"],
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

export type ContextMenuProps = Pick<MenuPlan, "title" | "contexts">

export const ContextMenu = (
  name: string,
  { title, contexts }: ContextMenuProps,
  action: CommandAction,
) =>
  make(
    "Chrome.ContextMenu",
    name,
    Effect.gen(function* () {
      if (
        !validId(name) ||
        !title.trim() ||
        !contexts.length ||
        new Set(contexts).size !== contexts.length ||
        contexts.some((context) => !["page", "frame", "selection"].includes(context))
      ) {
        return yield* new PlanError({ message: `Invalid context menu: ${name}` })
      }
      const graph = yield* Registry
      const target = yield* commandTarget(action)
      yield* Binding.link(name, "invoke", target.id, ["activeTab", "scripting", "contextMenus"])
      graph.menus.set(name, { name, title, contexts, action: target.id, file: target.file })
      return { name }
    }),
  )

export { ActionDefect, TransportError } from "../browser/dispatch.ts"
export { Clipboard, ClipboardError } from "./clipboard.ts"
export { type PanelImplementation, Popup, type PopupProps } from "./panel.ts"
export { closePopup, openShortcuts, PopupError } from "./popup.ts"
export { Storage, StorageError, type StorageOptions } from "./storage.ts"
export { ContentUI, type ContentUISession } from "./ui.ts"
