import { Effect } from "effect"
import { permissionFor } from "./capability.ts"
import { type ChromeFields, chromeFields } from "./chrome/manifest.ts"
import type { Metadata } from "./extension.ts"
import { type FirefoxFields, firefoxFields } from "./firefox/manifest.ts"
import type { CommandPlan, Graph, Plan, TargetGraph } from "./plan.ts"
import { type CommandProps, declarations } from "./registration.ts"
import { PlanError } from "./resource.ts"
import { type SafariFields, safariFields } from "./safari/manifest.ts"
import { shortcutFor } from "./shortcut.ts"
import { type TargetName, targetLabels } from "./target.ts"

interface Command {
  readonly description: string
  readonly suggested_key?: NonNullable<CommandProps["shortcut"]>
}

export type Manifest = Omit<Metadata, "targets" | "author"> & {
  readonly manifest_version: 3
  readonly permissions: readonly string[]
  readonly commands?: Readonly<Record<string, Command>>
  readonly author?: string | { readonly email: string }
  readonly action?: { readonly default_popup?: "popup.html"; readonly default_title?: string }
} & BrowserFields

type BrowserFields =
  | ChromeFields
  | ((FirefoxFields | SafariFields) & {
      readonly chrome_url_overrides?: never
      readonly host_permissions?: never
      readonly content_scripts?: never
    })

function manifestFields(
  view: TargetGraph,
  background: boolean,
): Effect.Effect<BrowserFields, PlanError> {
  const { target } = view
  switch (target.name) {
    case "chrome":
      return chromeFields(view, background)
    case "firefox":
      return firefoxFields(target, background)
    case "safari":
      return Effect.succeed(safariFields(background))
  }
}

function validVersion(version: string) {
  if (typeof version !== "string") return false
  const parts = version.split(".")
  return (
    parts.length <= 4 &&
    parts.some((n) => Number(n) > 0) &&
    parts.every((n) => /^(0|[1-9][0-9]{0,4})$/.test(n) && Number(n) <= 65535)
  )
}

function invalid(target: TargetName, field: string, message: string, resource?: string) {
  return new PlanError({
    message,
    details: { code: "LAPEL_MANIFEST", target, field, ...(resource && { resource }) },
  })
}

function metadataProblem(
  { name, version, description, icons, author }: Metadata,
  target: TargetName,
) {
  if (typeof name !== "string" || !name.trim() || name.length > 75) {
    return invalid(target, "name", "Extension name must contain 1–75 characters")
  }
  if (!validVersion(version)) {
    return new PlanError({ message: `Invalid ${targetLabels[target]} version "${version}"` })
  }
  if (description !== undefined && (typeof description !== "string" || description.length > 132)) {
    return invalid(
      target,
      "description",
      "Extension description must be a string of up to 132 characters",
    )
  }
  if (
    author !== undefined &&
    (typeof author?.email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(author.email))
  ) {
    return invalid(target, "author", "Extension author needs an email address")
  }
  if (icons !== undefined) {
    const entries = icons && Object.entries(icons)
    if (
      !entries?.length ||
      Array.isArray(icons) ||
      entries.some(
        ([size, path]) =>
          !/^[1-9]\d*$/.test(size) ||
          !Number.isSafeInteger(Number(size)) ||
          typeof path !== "string" ||
          !/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+$/.test(path) ||
          path.endsWith(".") ||
          path.includes(".."),
      )
    ) {
      return invalid(target, "icons", "Icons need positive integer sizes and safe relative paths")
    }
  }
}

const limitsSuggestedShortcuts = {
  chrome: true,
  firefox: false,
  safari: true,
} satisfies Record<TargetName, boolean>

function* manifestCommands(view: TargetGraph) {
  const { target } = view
  const commands: Record<string, Command> = {}
  let suggestions = 0
  for (const { name } of view.commands) {
    const props = view.commandProps[name]
    if (typeof props?.description !== "string" || !props.description.trim()) {
      return yield* invalid(target.name, "description", `Command ${name} needs a description`, name)
    }
    const shortcut = yield* shortcutFor(target, name, props)
    if (shortcut && limitsSuggestedShortcuts[target.name] && ++suggestions > 4) {
      return yield* invalid(
        target.name,
        "shortcut",
        `${targetLabels[target.name]} accepts at most four suggested shortcuts`,
        name,
      )
    }
    commands[name] = {
      description: props.description,
      ...(shortcut && { suggested_key: shortcut }),
    }
  }
  return commands
}

export function undeclaredTarget(id: string, target: TargetName, expected: readonly TargetName[]) {
  return new PlanError({
    message: `Extension ${id} does not declare target ${target}`,
    details: {
      code: "LAPEL_TARGET_UNDECLARED",
      target,
      field: "targets",
      expected,
      actual: target,
    },
  })
}

function safariRoutes({ commands, menus }: TargetGraph) {
  // A command and a menu may invoke the same action. Only case variants need
  // disambiguation on a case-insensitive filesystem.
  const paths = new Map<string, string>()
  const counts = new Map<string, number>()
  function route<T extends CommandPlan>(entry: T) {
    const { action } = entry
    let invocation = paths.get(action)
    if (!invocation) {
      const key = action.toLowerCase()
      const index = counts.get(key) ?? 0
      invocation = `content/invoke/${action}${index ? `.${index}` : ""}.js`
      paths.set(action, invocation)
      counts.set(key, index + 1)
    }
    return { ...entry, invocation }
  }
  return { commands: commands.map(route), menus: menus.map(route) }
}

export const compileTarget = /* @__PURE__ */ Effect.fn("Lapel.compileTarget")(function* (
  graph: Graph,
  name: TargetName,
): Effect.fn.Return<Plan, PlanError> {
  const view = graph.targets.find(({ target }) => target.name === name)
  if (!view)
    return yield* undeclaredTarget(
      graph.id,
      name,
      graph.targets.map(({ target }) => target.name),
    )
  const { target, metadata, popup, worker } = view
  const problem = metadataProblem(metadata, name)
  if (problem) return yield* problem
  if (name !== "chrome") {
    const resource = worker ?? view.scripts.find((script) => script.automatic)
    if (resource)
      return yield* new PlanError({
        message: `${resource.id} requires Chrome`,
        details: { code: "LAPEL_TARGET_UNSUPPORTED", target: name, resource: resource.id },
      })
  }
  const permissions: Record<string, readonly string[]> = {}
  const granted = Object.assign({}, ...Object.values(view.grants ?? {}), worker?.permissions)
  for (const [requirement, reasons] of Object.entries(view.permissions)) {
    const permission = permissionFor(target, requirement, granted)
    if (!permission)
      return yield* new PlanError({
        message: `Unsupported permission requirement ${requirement} for ${name}`,
        details: {
          code: "LAPEL_TARGET_UNSUPPORTED",
          target: name,
          capability: requirement,
          field: "permissions",
        },
      })
    permissions[permission] = reasons
  }
  const commands = yield* manifestCommands(view)
  const hasRoutes = view.commands.length > 0 || view.menus.length > 0
  const fields = yield* manifestFields(view, hasRoutes || worker !== undefined)
  // WebKit reports a manifest error when the description is missing or empty.
  const description =
    target.name === "safari" && !metadata.description?.trim() ? metadata.name : metadata.description
  const manifest: Manifest = {
    manifest_version: 3,
    ...fields,
    name: metadata.name,
    ...(metadata.icons && { icons: metadata.icons }),
    version: metadata.version,
    ...(description !== undefined && { description }),
    // Chrome reads an object. Firefox and Safari show the value as text.
    ...(metadata.author && {
      author: name === "chrome" ? { email: metadata.author.email } : metadata.author.email,
    }),
    ...(view.commands.length > 0 && { commands }),
    ...((hasRoutes || popup) && {
      action: popup ? { default_popup: "popup.html", default_title: popup.title } : {},
    }),
    permissions: Object.keys(permissions).sort(),
  }
  const plan = {
    ...view,
    ...(target.name === "safari" && safariRoutes(view)),
    permissions,
    manifest,
  }
  const owners = declarations.get(view)
  if (owners) declarations.set(plan, owners)
  return plan
})

export const compileChrome = (graph: Graph) => compileTarget(graph, "chrome")
export const compileFirefox = (graph: Graph) => compileTarget(graph, "firefox")
export const compileSafari = (graph: Graph) => compileTarget(graph, "safari")
