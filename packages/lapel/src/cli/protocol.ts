import * as Schema from "effect/Schema"
import { targetLabels, targetNames } from "../target.ts"
import { Covers, Installation } from "../testing/protocol.ts"

export { schemaVersion } from "./version.ts"

export const firefoxNativeSetup =
  "Use Firefox 153+ in an offline Linux Docker container with --network none, Xvfb, xauth, xdotool, xclip and LAPEL_FIREFOX_NATIVE=1. See docs/browser-tests.md."

export const TargetName = Schema.Literals(targetNames)

export const TestTargets = Schema.NonEmptyArray(TargetName).check(Schema.isUnique())
export const TestRef = Schema.Struct({
  id: Schema.String,
  layer: Schema.String,
  file: Schema.String,
  targets: Schema.optionalKey(TestTargets),
  name: Schema.optionalKey(Schema.String),
  uses: Schema.optionalKey(Schema.Array(Schema.String)),
  installation: Schema.optionalKey(Installation),
  covers: Schema.optionalKey(Covers),
})
export type TestRef = typeof TestRef.Type

// A coverage declaration associates one case with several operations.
// The test retains its own ID for dispatch and verification.
export function matchesId(test: Pick<TestRef, "id" | "layer" | "covers">, id: string) {
  return test.id === id || (test.layer === "browser" && !!test.covers?.includes(id))
}

export function appliesTo(
  test: Pick<TestRef, "layer" | "targets" | "installation">,
  target: typeof TargetName.Type,
) {
  return (
    ((test.layer !== "chrome" && !test.installation) || target === "chrome") &&
    (!test.targets || test.targets.includes(target))
  )
}

export const DiagnosticFields = Schema.Struct({
  code: Schema.String,
  status: Schema.optionalKey(Schema.Literal("blocked")),
  phase: Schema.String,
  message: Schema.String,
  next: Schema.String,
  target: Schema.optionalKey(TargetName),
  capability: Schema.optionalKey(Schema.String),
  resource: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  field: Schema.optionalKey(Schema.String),
  binding: Schema.optionalKey(Schema.String),
  expected: Schema.optionalKey(Schema.Array(Schema.String)),
  actual: Schema.optionalKey(Schema.String),
  related: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** Only construct with public metadata. Never attach a thrown cause or user content. */
export class Diagnostic extends Error {
  constructor(readonly fields: typeof DiagnosticFields.Type) {
    super(fields.message)
  }
}

export const InstallationFailure = Schema.Literals([
  "LAPEL_INSTALLATION_OFFLINE",
  "LAPEL_PREVIOUS_ZIP",
  "LAPEL_INSTALLATION_SETUP",
])

// Only a fixed code crosses the runner boundary. Never echo an archive
// location, browser exception or fixture value in a diagnostic.
export function installationIssue(
  code: typeof InstallationFailure.Type,
): typeof DiagnosticFields.Type {
  switch (code) {
    case "LAPEL_INSTALLATION_OFFLINE":
      return {
        code,
        phase: "chrome",
        status: "blocked",
        message: "Installed scenarios require an isolated Chrome runner.",
        next: "Run the selected tests in a disposable Linux Docker container with --network none. See docs/installed.md.",
      }
    case "LAPEL_PREVIOUS_ZIP":
      return {
        code,
        phase: "chrome",
        message: "Could not verify the pinned previous extension.",
        next: "Set LAPEL_PREVIOUS_ZIP to the reviewed Chrome ZIP or to a directory of <sha256>.zip files. See docs/installed.md for archive limits.",
      }
    case "LAPEL_INSTALLATION_SETUP":
      return {
        code,
        phase: "chrome",
        message: "Chrome could not start the selected installation.",
        next: "Check the previous and current MV3 manifests, worker entry points, storage permission and Chromium version.",
      }
  }
}

export const safariSetup =
  "Use a fresh macOS guest with Safari 27+ closed and Remote Automation enabled. Finish any other WebDriver session. If Safari reopened at login, save your work and quit Safari yourself before retrying. See docs/dev.md#safari."

export function validateResources(
  nodes: readonly {
    readonly id: string
    readonly type: string
    readonly automatic?: unknown
    readonly role?: string
  }[],
  tests: readonly TestRef[],
  target: typeof TargetName.Type,
) {
  const types = new Map(nodes.map(({ id, type }) => [id, type]))
  const services = new Set(nodes.flatMap(({ id, role }) => (role === "service" ? [id] : [])))
  const inMainWorld = new Set(
    nodes.flatMap(({ id, automatic }) =>
      typeof automatic === "object" &&
      automatic !== null &&
      "world" in automatic &&
      automatic.world === "main"
        ? [id]
        : [],
    ),
  )
  for (const { id, layer, uses, targets, installation, covers } of tests) {
    // Say why before the generic checks, which cannot.
    const refuse = (code: string, resource: string, message: string, next: string) =>
      new Diagnostic({
        code,
        phase: "test",
        source: "lapel.tests.ts",
        target,
        resource,
        message,
        next,
      })
    if (layer === "browser" && target !== "chrome" && uses?.includes("newTab"))
      throw refuse(
        "LAPEL_TARGET_UNSUPPORTED",
        id,
        `New tab scenarios require Chrome. ${targetLabels[target]} has no Chrome.NewTab support.`,
        'Restrict this registration with Test.forTargets(["chrome"], ...).',
      )
    const type = types.get(id)
    if (!type)
      throw new Diagnostic({
        code: "LAPEL_TEST_RESOURCE",
        phase: "test",
        source: "lapel.tests.ts",
        target,
        resource: id,
        message: "A test references an unreachable resource.",
        next: `Run bun lapel inspect --target ${target} --json and select a reachable nodes[].id, or restrict this registration with Test.forTargets.`,
      })
    const mounted = covers?.find((key) => services.has(key))
    if (mounted)
      throw refuse(
        "LAPEL_INSTALLATION_TARGET",
        mounted,
        "A mount service isn't a command, so no scenario can cover it.",
        "Remove it from covers. Check what the mounted element does in the scenario itself.",
      )
    if (installation || uses?.includes("extension")) {
      for (const key of [id, ...(covers ?? [])]) {
        if (types.get(key) === "Chrome.NewTabCommand")
          throw refuse(
            "LAPEL_INSTALLATION_TARGET",
            key,
            "Installed scenarios cannot prove new tab commands. Only popup and overlay commands can be covered.",
            "Remove the command from covers. Check its effect with newTab assertions.",
          )
        if (inMainWorld.has(key))
          throw refuse(
            "LAPEL_INSTALLATION_TARGET",
            key,
            "Main-world scripts have no trace hooks, so page.expectScript cannot observe them.",
            "Target an isolated script, or check what the script does with page.expectAttached.",
          )
      }
      const allowed = (key: string, primary: boolean) => {
        switch (types.get(key)) {
          case "Chrome.Worker":
            return true
          case "Browser.Popup":
            return !!uses?.includes("popup")
          case "Chrome.NewTab":
            return !!uses?.includes("newTab")
          case "Browser.ContentScript":
            return !!nodes.find((node) => node.id === key)?.automatic
          case "Chrome.WorkerAction":
            return !primary
          case "Browser.PopupCommand":
            return !primary && uses?.includes("popup")
          case "Chrome.ContentCommand":
            return !primary && !!nodes.find((node) => node.id === key.split("/")[0])?.automatic
          default:
            return false
        }
      }
      if (
        !installation ||
        layer !== "browser" ||
        target !== "chrome" ||
        targets?.length !== 1 ||
        targets[0] !== "chrome" ||
        !uses?.length ||
        uses.some((service) => ["keyboard", "menu", "clipboard"].includes(service)) ||
        (installation.previous && !uses.includes("extension")) ||
        !allowed(id, true) ||
        covers?.some((key) => !allowed(key, false))
      )
        throw new Diagnostic({
          code: "LAPEL_INSTALLATION_TARGET",
          target,
          phase: "test",
          source: "lapel.tests.ts",
          resource: id,
          message:
            "Installed scenarios require a reachable Chrome worker, automatic script, popup or new tab.",
          next: "Check the Chrome target, declared services and covered controls, worker actions or resources. Native input requires a separate scenario.",
        })
      // A popup needs an active tab. Worker proof also starts with a document,
      // its popup or a new tab, whether it observes a cold wake or a direct action.
      if (!uses.includes("newTab") && (!uses.includes("page") || !installation.origins.length))
        throw new Diagnostic({
          code: "LAPEL_INSTALLATION_TARGET",
          target,
          phase: "test",
          source: "lapel.tests.ts",
          resource: id,
          message: "Installed browser scenarios require a fixture page and an allowed origin.",
          next: "Declare BrowserTest.Page in uses and list the fixture's HTTP or HTTPS origin in installation.origins. Call page.open with a URL on that origin.",
        })
      continue
    }
    if (layer !== "browser") continue
    if (uses?.includes("fixture"))
      throw new Diagnostic({
        code: "LAPEL_INSTALLATION_TARGET",
        phase: "test",
        target,
        source: "lapel.tests.ts",
        resource: id,
        message: "Network fixtures require an offline Chrome installation.",
        next: "Declare installation.origins and the Chrome target on this browser scenario.",
      })
    const service =
      type === "Browser.Command"
        ? "keyboard"
        : type === "Browser.ContextMenu"
          ? "menu"
          : type === "Browser.Popup"
            ? "popup"
            : type === "Chrome.NewTab"
              ? "newTab"
              : null
    if (!service || !uses?.includes(service))
      throw new Diagnostic({
        code: "LAPEL_TEST_TRIGGER",
        target,
        phase: "test",
        source: "lapel.tests.ts",
        resource: id,
        message: "A browser scenario must declare the service for its target trigger.",
        next: "Register a command with Keyboard, context menu with Menu, panel with Popup or new tab page with NewTab.",
      })
    // Only the target page is certain to run the commands of its own table.
    const operation =
      type === "Browser.Popup"
        ? "Browser.PopupCommand"
        : type === "Chrome.NewTab"
          ? "Chrome.NewTabCommand"
          : undefined
    const foreign = covers?.find(
      (key) => !operation || types.get(key) !== operation || key.split("/")[0] !== id,
    )
    if (foreign !== undefined)
      throw refuse(
        "LAPEL_INSTALLATION_TARGET",
        foreign,
        "A scenario without installation covers only commands of the popup or new tab it targets.",
        "Target the page whose commands table declares this command, or declare installation to cover it.",
      )
  }
}
