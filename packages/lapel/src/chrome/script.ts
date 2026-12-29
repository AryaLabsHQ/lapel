import { Effect } from "effect"
import * as Action from "../action.ts"
import type { AutomaticScript, ScriptActivation, ScriptRegistration } from "../registration.ts"
import { make, PlanError, Registry, type Resource, validId } from "../resource.ts"
import { type Automatic, automaticMethods, type WithActions } from "./automatic.ts"
import { type MainWorld, mainWorldMethods } from "./main-world.ts"
import { validMatches } from "./matches.ts"

interface ScriptLocation {
  readonly entry: string
  readonly injection: "on-demand"
  readonly world: "isolated"
}

type Placement = Omit<AutomaticScript, "world">

export type AutomaticContentScriptProps<D extends Action.Definitions = never> = Placement & {
  readonly entry: string
  readonly injection: "automatic"
  readonly world: "isolated"
  /**
   * A small entry that decides when `entry` runs. "inline" ships both in one file. "worker" keeps
   * them apart and needs a worker that already holds scripting and a host grant for every match.
   */
  readonly activation?: ScriptActivation
} & ([D] extends [never] ? { readonly actions?: never } : { readonly actions: D })

/** The page's own world has no extension APIs. Its scripts take no bindings and declare no actions. */
export type MainContentScriptProps = Placement & {
  readonly entry: string
  readonly injection: "automatic"
  readonly world: "main"
  readonly actions?: never
  /** The page could start or replace a deferred script in its own world. */
  readonly activation?: never
}

type AutomaticProps =
  | AutomaticContentScriptProps
  | AutomaticContentScriptProps<Action.Definitions>
  | MainContentScriptProps

function scriptResource(id: string, props: ScriptLocation | AutomaticProps) {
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
        const { matches, runAt, broadAccess, world, activation } = props
        if (
          !validId(id) ||
          typeof props.entry !== "string" ||
          !props.entry.trim() ||
          (world !== "isolated" && world !== "main") ||
          (world === "main" && props.actions !== undefined) ||
          (props.actions !== undefined && (!props.actions || !Object.keys(props.actions).length)) ||
          !validMatches(matches, broadAccess) ||
          !["document_start", "document_end", "document_idle"].includes(runAt)
        ) {
          return yield* new PlanError({
            message: `Invalid automatic content script ${id}. Expected a local entry, unique match patterns, a valid runAt and nonempty actions if specified. Patterns for every host or local files need a broadAccess reason, and other patterns take none. Only isolated scripts can declare actions.`,
            details: { code: "LAPEL_CONTENT_CONTRACT", resource: id },
          })
        }
        const isolated: boolean = world === "isolated"
        if (
          activation !== undefined &&
          (!isolated ||
            !activation ||
            typeof activation.entry !== "string" ||
            !activation.entry.trim() ||
            (activation.load !== "inline" && activation.load !== "worker"))
        )
          return yield* new PlanError({
            message: `Invalid activation for ${id}. Expected a local entry and load "inline" or "worker". Only isolated scripts can wait for an activation.`,
            details: { code: "LAPEL_ACTIVATION", resource: id, field: "activation" },
          })
        automatic = {
          matches: [...matches].sort(),
          runAt,
          ...(broadAccess !== undefined && { broadAccess }),
          ...(world === "main" && { world }),
        }
      } else if (!validId(id) || props.world !== "isolated" || props.injection !== "on-demand") {
        return yield* new PlanError({ message: `Invalid on-demand content script: ${id}` })
      }
      const script: ScriptRegistration = {
        ...(automatic && { automatic }),
        ...(automatic &&
          props.injection === "automatic" &&
          props.activation && { activation: props.activation }),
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

export interface ContentScriptProps<
  D extends Action.Definitions = Action.Definitions,
> extends ScriptLocation {
  readonly actions: D
}

export function ContentScript<const D extends Action.Definitions>(
  id: string,
  props: ContentScriptProps<D>,
) {
  return Action.methods(scriptResource(id, props), props.actions)
}

export function ChromeContentScript<const Id extends string>(
  id: Id,
  props: AutomaticContentScriptProps,
): Automatic
export function ChromeContentScript(id: string, props: MainContentScriptProps): MainWorld
export function ChromeContentScript<const D extends Action.Definitions>(
  id: string,
  props: keyof D extends never ? never : AutomaticContentScriptProps<D>,
): WithActions<D>
export function ChromeContentScript<const D extends Action.Definitions>(
  id: string,
  props: ContentScriptProps<D>,
): ReturnType<typeof ContentScript<D>>
export function ChromeContentScript(
  id: string,
  props: ContentScriptProps | AutomaticProps,
): Resource<ScriptRegistration> {
  if (props.injection !== "automatic") return ContentScript(id, props)
  if (props.world === "main") return mainWorldMethods(automaticHost(id, props))
  return automaticMethods(automaticHost(id, props), props.actions)
}

export function automaticHost(id: string, props: AutomaticProps) {
  // Keep sender authorization aligned with the match patterns used by the manifest.
  const matches = Array.isArray(props.matches) ? Object.freeze([...props.matches]) : props.matches
  const { broadAccess, world } = props
  return Object.assign(scriptResource(id, { ...props, matches }), {
    matches,
    world,
    ...(broadAccess !== undefined && { broadAccess }),
  })
}
