import { Effect } from "effect"
import type { Metadata } from "../extension.ts"
import type { CommandPlan } from "../plan.ts"
import { PlanError, type Registry } from "../resource.ts"
import { shortcutProblem } from "./shortcut.ts"

export interface ScriptRegistration {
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

export interface CommandProps {
  readonly description: string
  readonly shortcut?: {
    readonly default: string
    readonly mac?: string
    readonly windows?: string
    readonly linux?: string
    readonly chromeos?: string
  }
}

export interface CommandRegistration {
  readonly route: CommandPlan
  readonly props: CommandProps
}

function validVersion(version: string) {
  const parts = version.split(".")
  return (
    parts.length <= 4 &&
    parts.some((n) => Number(n) > 0) &&
    parts.every((n) => /^(0|[1-9][0-9]{0,4})$/.test(n) && Number(n) <= 65535)
  )
}

export const manifestFor = Effect.fn("Lapel.manifest")(function* (
  metadata: Metadata,
  graph: Registry["Service"],
) {
  if (metadata.name.trim().length === 0 || metadata.name.length > 75) {
    return yield* new PlanError({ message: "Extension name must contain 1–75 characters" })
  }
  if (!validVersion(metadata.version)) {
    return yield* new PlanError({ message: `Invalid Chrome version "${metadata.version}"` })
  }
  if (metadata.description !== undefined && metadata.description.length > 132) {
    return yield* new PlanError({ message: "Extension description exceeds 132 characters" })
  }
  const commands: NonNullable<chrome.runtime.ManifestV3["commands"]> = {}
  let suggestions = 0
  for (const [name, command] of [...graph.commands].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const { description, shortcut } = command.props
    if (!description.trim()) {
      return yield* new PlanError({ message: `Command ${name} needs a description` })
    }
    const problem = shortcut && shortcutProblem(shortcut)
    if (problem) return yield* new PlanError({ message: `${name}: ${problem}` })
    if (shortcut && ++suggestions > 4) {
      return yield* new PlanError({ message: "Chrome accepts at most four suggested shortcuts" })
    }
    commands[name] = { description, ...(shortcut && { suggested_key: shortcut }) }
  }
  const [popup] = graph.popups.values()
  const worker = graph.commands.size > 0 || graph.menus.size > 0
  if (metadata.icons) {
    const entries = Object.entries(metadata.icons)
    if (
      !entries.length ||
      entries.some(
        ([size, path]) =>
          !/^[1-9]\d*$/.test(size) ||
          !Number.isSafeInteger(Number(size)) ||
          !/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+$/.test(path) ||
          path.endsWith(".") ||
          path.includes(".."),
      )
    ) {
      return yield* new PlanError({
        message: "Icons need positive integer sizes and safe relative paths",
      })
    }
  }
  return {
    manifest_version: 3,
    minimum_chrome_version: "106",
    name: metadata.name,
    ...(metadata.icons && { icons: metadata.icons }),
    version: metadata.version,
    ...(metadata.description !== undefined && { description: metadata.description }),
    ...(graph.commands.size > 0 && { commands }),
    ...(worker && {
      background: { service_worker: "worker.js", type: "module" },
    }),
    ...((worker || popup) && {
      action: popup ? { default_popup: "popup.html", default_title: popup.title } : {},
    }),
    permissions: [...graph.permissions.keys()].sort(),
  } satisfies chrome.runtime.ManifestV3
})
