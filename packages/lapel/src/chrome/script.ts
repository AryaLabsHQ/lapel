import { Effect } from "effect"
import * as Action from "../action.ts"
import { make, PlanError, Registry, type Resource, validId } from "../resource.ts"
import type { ScriptRegistration } from "./manifest.ts"
export interface ContentScriptProps {
  readonly entry: string
  readonly injection: "on-demand"
  readonly world: "isolated"
}

function scriptResource(id: string, props: ContentScriptProps) {
  const host: Resource<ScriptRegistration> = make(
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
        locals: new Map(),
        declaration: host,
      }
      graph.scripts.set(id, script)
      return script
    }),
  )
  return host
}

export function legacyScript(id: string, props: ContentScriptProps) {
  const host = scriptResource(id, props)
  return Object.assign(host, { action: Action.on(host), contract: Action.contract(host) })
}

export function tableScript<const D extends Action.Definitions>(
  id: string,
  props: ContentScriptProps & { readonly actions: D },
) {
  return Action.methods(scriptResource(id, props), props.actions)
}

// The original Markdown example still uses named action exports.
export function ContentScript<const D extends Action.Definitions>(
  id: string,
  props: ContentScriptProps & { readonly actions: D },
): ReturnType<typeof Action.methods<D>>
export function ContentScript(
  id: string,
  props: ContentScriptProps,
): ReturnType<typeof legacyScript>
export function ContentScript(
  id: string,
  props: ContentScriptProps & { readonly actions?: Action.Definitions },
) {
  return props.actions
    ? tableScript(id, { ...props, actions: props.actions })
    : legacyScript(id, props)
}
