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
  readonly runAt: "document_start" | "document_end" | "document_idle"
}

export interface ScriptRegistration {
  readonly automatic?: AutomaticScript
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

export interface PopupRegistration {
  readonly styles?: readonly string[]
  readonly id: string
  readonly title: string
  readonly entry: string
  readonly declaration: object
  readonly bindings: readonly string[]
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
