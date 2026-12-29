import type { CommandPlan, TargetGraph } from "./plan.ts"
import type { TargetName } from "./target.ts"

// Link CLI diagnostics to the live declarations without serializing them in a graph or plan.
export const declarations = /* @__PURE__ */ new WeakMap<TargetGraph, ReadonlyMap<string, object>>()

export interface WorkerRegistration {
  readonly id: string
  readonly entry: string
  readonly declaration: object
  readonly permissions: Readonly<Record<string, string>>
  readonly hosts: Readonly<Record<string, string>>
}

export interface AutomaticScript {
  readonly matches: readonly string[]
  /** Why the script needs patterns that cover every host or local files. */
  readonly broadAccess?: string
  /** Set for a script that shares the page's own JavaScript world. */
  readonly world?: "main"
  readonly runAt: "document_start" | "document_end" | "document_idle"
}

/** A small entry that decides when the rest of an automatic script runs. */
export interface ScriptActivation {
  readonly entry: string
  /** Keep the full script in the same file, or have the worker inject it on demand. */
  readonly load: "inline" | "worker"
}

export interface ScriptRegistration {
  readonly automatic?: AutomaticScript
  readonly activation?: ScriptActivation
  readonly id: string
  readonly file: string
  readonly entry: string
  readonly contracts: Map<string, object>
  readonly declaration: object
  readonly locals: Map<string, Set<string>>
  readonly actions: Map<
    string,
    { readonly declaration: object; readonly bindings: readonly string[] }
  >
}

export interface ComputeRegistration {
  readonly id: string
  readonly entry: string
  readonly file: string
  readonly declaration: object
}

export interface PopupRegistration {
  /** Put modules that the page imports dynamically in files of their own. */
  readonly lazyModules?: true
  readonly styles?: readonly string[]
  readonly id: string
  readonly title: string
  readonly entry: string
  readonly declaration: object
  readonly bindings: readonly string[]
}

export interface NewTabRegistration extends PopupRegistration {
  readonly description?: string
  readonly html: { readonly lang: string; readonly class?: string }
}

interface Shortcut {
  readonly default: string
  readonly mac?: string
  readonly windows?: string
  readonly linux?: string
  readonly chromeos?: string
}

export interface CommandProps {
  readonly description: string
  readonly shortcut?: Shortcut
  readonly shortcutOverrides?: Readonly<Partial<Record<TargetName, Partial<Shortcut>>>>
}

export interface CommandRegistration {
  readonly route: CommandPlan
  readonly props: CommandProps
}
