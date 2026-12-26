import { Effect } from "effect"
import * as Action from "../action.ts"
import type { ScriptRegistration } from "../registration.ts"
import { make, PlanError, Registry, type Resource, validId } from "../resource.ts"

interface ScriptLocation {
  readonly entry: string
  readonly injection: "on-demand"
  readonly world: "isolated"
}

function scriptResource(id: string, props: ScriptLocation) {
  const host: Resource<ScriptRegistration> = make(
    "Browser.ContentScript",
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

export function legacyScript(id: string, props: ScriptLocation) {
  const host = scriptResource(id, props)
  return Object.assign(host, { action: Action.on(host), contract: Action.contract(host) })
}

export interface ContentScriptProps<D extends Action.Definitions = Action.Definitions>
  extends ScriptLocation {
  readonly actions: D
}

export function ContentScript<const D extends Action.Definitions>(
  id: string,
  props: ContentScriptProps<D>,
) {
  return Action.methods(scriptResource(id, props), props.actions)
}
