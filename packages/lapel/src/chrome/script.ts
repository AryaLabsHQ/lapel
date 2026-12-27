import { Effect } from "effect"
import * as Action from "../action.ts"
import type { AutomaticScript, ScriptRegistration } from "../registration.ts"
import { make, PlanError, Registry, type Resource, validId } from "../resource.ts"
import { withStartup } from "./entry.ts"
import { validMatches } from "./matches.ts"

interface ScriptLocation {
  readonly entry: string
  readonly injection: "on-demand"
  readonly world: "isolated"
}

export interface AutomaticContentScriptProps extends AutomaticScript {
  readonly entry: string
  readonly injection: "automatic"
  readonly world: "isolated"
  readonly actions?: never
}

function scriptResource(id: string, props: ScriptLocation | AutomaticContentScriptProps) {
  const host: Resource<ScriptRegistration> = make(
    "Browser.ContentScript",
    id,
    Effect.gen(function* () {
      const graph = yield* Registry
      let automatic: AutomaticScript | undefined
      if (props.injection === "automatic") {
        if (graph.target.name !== "chrome")
          return yield* new PlanError({
            message: `Automatic content script ${id} requires a Chrome target`,
            details: {
              code: "LAPEL_TARGET_UNSUPPORTED",
              resource: id,
              target: graph.target.name,
              capability: "automatic",
            },
          })
        const { matches, runAt } = props
        if (
          !validId(id) ||
          typeof props.entry !== "string" ||
          !props.entry.trim() ||
          props.world !== "isolated" ||
          props.actions !== undefined ||
          !validMatches(matches) ||
          !["document_start", "document_end", "document_idle"].includes(runAt)
        ) {
          return yield* new PlanError({
            message: `Invalid automatic content script ${id}. Expected an isolated entry, unique match patterns and a valid runAt.`,
            details: { code: "LAPEL_CONTENT_CONTRACT", resource: id },
          })
        }
        automatic = { matches: [...matches].sort(), runAt }
      } else if (!validId(id) || props.world !== "isolated" || props.injection !== "on-demand") {
        return yield* new PlanError({ message: `Invalid on-demand content script: ${id}` })
      }
      const script: ScriptRegistration = {
        ...(automatic && { automatic }),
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

export function ChromeContentScript(
  id: string,
  props: AutomaticContentScriptProps,
): ReturnType<typeof withStartup<ScriptRegistration>>
export function ChromeContentScript<const D extends Action.Definitions>(
  id: string,
  props: ContentScriptProps<D>,
): ReturnType<typeof ContentScript<D>>
export function ChromeContentScript<const D extends Action.Definitions>(
  id: string,
  props: ContentScriptProps<D> | AutomaticContentScriptProps,
) {
  return props.injection === "automatic"
    ? withStartup(scriptResource(id, props))
    : ContentScript(id, props)
}
