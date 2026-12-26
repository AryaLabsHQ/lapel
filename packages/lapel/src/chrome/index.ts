import { Effect, type Schema } from "effect"
import * as Action from "../action.ts"
import * as Binding from "../binding.ts"
import type { MenuPlan } from "../plan.ts"
import { make, PlanError, Registry, type Resource, validId } from "../resource.ts"
import type { CommandProps, ScriptRegistration } from "./manifest.ts"

export type { CommandProps } from "./manifest.ts"

export interface ContentScriptProps {
  readonly entry: string
  readonly injection: "on-demand"
  readonly world: "isolated"
}

export const ContentScript = (id: string, props: ContentScriptProps) => {
  const host = make(
    "Chrome.ContentScript",
    id,
    Effect.gen(function* () {
      const graph = yield* Registry
      if (!validId(id) || props.world !== "isolated" || props.injection !== "on-demand") {
        return yield* new PlanError({ message: `Invalid on-demand content script: ${id}` })
      }
      const script: ScriptRegistration = {
        id,
        file: `content/${id}.js`,
        entry: props.entry,
        actions: new Map(),
        contracts: new Map(),
      }
      graph.scripts.set(id, script)
      return script
    }),
  )
  return Object.assign(host, { action: Action.on(host), contract: Action.contract(host) })
}

type CommandAction = Resource<Action.Reference> & {
  readonly rpc: { readonly payloadSchema: Schema.Codec<void, unknown> }
}

export const Command = (name: string, props: CommandProps, action: CommandAction) =>
  make(
    "Chrome.Command",
    name,
    Effect.gen(function* () {
      const graph = yield* Registry
      if (!validId(name)) {
        return yield* new PlanError({ message: `Invalid command name: ${name}` })
      }
      const target = yield* action
      const route = { name, action: target.id, file: target.file }
      yield* Binding.link(name, "invoke", target.id, ["activeTab", "scripting"])
      graph.commands.set(name, { route, props })
      return { name }
    }),
  )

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
      const target = yield* action
      yield* Binding.link(name, "invoke", target.id, ["activeTab", "scripting", "contextMenus"])
      graph.menus.set(name, { name, title, contexts, action: target.id, file: target.file })
      return { name }
    }),
  )

export { ActionDefect, TransportError } from "../browser/dispatch.ts"
export { Clipboard, ClipboardError } from "./clipboard.ts"
export { client, closePopup, openShortcuts, Popup, PopupError, shortcut } from "./popup.ts"
export { Storage, StorageError, type StorageOptions } from "./storage.ts"
export { ContentUI, type ContentUISession } from "./ui.ts"
