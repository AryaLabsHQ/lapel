import { Schema } from "effect"
import { BrowserOperation } from "../testing/protocol.ts"
import type { Inspection } from "./change-select.ts"
import type { TestRef } from "./protocol.ts"
import type { TestReceipt } from "./tests.ts"

type Scenario = NonNullable<TestReceipt["scenarios"]>[number]
type Resource = Pick<Inspection["nodes"][number], "id" | "type" | "automatic" | "from">
type Resources = ReadonlyMap<string, Resource>

export function installationResources(nodes: readonly Resource[]): Resources {
  return new Map(nodes.map((node) => [node.id, node]))
}

export function installedRequirement(node: Resource | undefined) {
  switch (node?.type) {
    case "Chrome.Worker":
      return "worker.run"
    case "Chrome.WorkerAction":
      return "worker.action"
    case "Browser.ContentScript":
      return node.automatic ? "page.expectScript" : undefined
    case "Browser.Popup":
      return "popup.open"
  }
}

type Operation = NonNullable<ReturnType<typeof installedRequirement>>

export function currentSteps({ steps, previousSha256 }: Scenario) {
  if (previousSha256 === undefined) return steps
  const upgrade = steps.findIndex(({ op }) => op === "extension.upgrade")
  return upgrade < 0 ? [] : steps.slice(upgrade + 1)
}

// Only validated, successful cases reach grading. A direct call observes a
// reply from a particular world. It cannot attribute any side effect to UI.
export function installedObservation(id: string, required: Operation, scenario: Scenario) {
  if (scenario.status !== "passed") return
  let panel: string | undefined
  // A probe can only use the baseline sampled before its trigger. Rechecking a
  // script after a popup, direct call or seed does not sample a new document.
  let baseline: "document" | "click" | undefined
  let script: string | undefined
  let terminated = false
  let trigger: BrowserOperation | undefined
  let reply:
    | { action: string; caller: string; outcome: BrowserOperation; reply: "success" | "failure" }
    | undefined
  for (const { op, resource, caller, changed, reply: resultTag } of currentSteps(scenario)) {
    if (op === "background.terminate") terminated = true
    if (op === "page.open" || op === "page.navigate" || op === "popup.open") {
      if (terminated) trigger = op
      panel = op === "popup.open" ? resource : undefined
      script = undefined
      baseline = op === "popup.open" ? undefined : "document"
    } else if (op === "background.expectRunning" && trigger && required === "worker.run") {
      return { trigger, outcome: op }
    } else if (op === "popup.close") {
      panel = undefined
      baseline = undefined
    } else if (op === "page.expectScript") {
      script = resource
    } else if (op === "popup.click") {
      baseline = "click"
    } else if (op === "storage.seed") {
      script = undefined
      baseline = undefined
    } else if (op === "page.expectAction" || op === "popup.expectAction") {
      const source = op === "page.expectAction" ? caller : panel
      if (resource && source && resultTag) {
        const result = { action: resource, caller: source, outcome: op, reply: resultTag }
        if (required === "worker.action" && resource === id) return result
        // Prefer a full cold-start observation if this case also has one.
        if (required === "worker.run" && resource.startsWith(`${id}/`)) reply ??= result
        if (required === "page.expectScript" && script === id && caller === id) return result
      }
      script = undefined
      baseline = undefined
    } else if (op === "popup.expectText" && required === "popup.open" && panel === id) {
      return { outcome: op }
    } else if (changed === true) {
      const storage =
        op === "storage.expectRaw" || op === "storage.expect" || op === "storage.expectFields"
      if (
        baseline === "document" &&
        required === "page.expectScript" &&
        script === id &&
        (storage || op === "page.expectAttached")
      )
        return { outcome: op }
      if (baseline === "click" && required === "popup.open" && panel === id && storage)
        return { outcome: op }
    }
  }
  return reply
}

const isOperation = Schema.is(BrowserOperation)

// Resource identities and authorization come from the host's catalog, never
// from an echoed runner declaration. Mode and mechanism are checked separately.
export function validInstallation(scenario: Scenario, test: TestRef, resources: Resources) {
  const { steps, status, failedStep, previousSha256 } = scenario
  if (
    !test.installation ||
    !test.uses ||
    test.layer !== "browser" ||
    scenario.name !== test.name ||
    steps.length > 256
  )
    return false
  const previous = test.installation.previous?.sha256
  if (steps.length && (steps[0]?.op === "extension.installPrevious") !== !!previous) return false
  if (previousSha256 !== (steps.length ? previous : undefined)) return false
  if (installedRequirement(resources.get(test.id)) === "worker.action") return false
  let upgraded = false
  let sameId = false
  let page = false
  let panel: string | undefined
  let checkpoint = false
  let cold: "stopped" | "triggered" | undefined
  for (const [index, { op, resource, caller }] of steps.entries()) {
    if (!test.uses.includes(op.split(".")[0] ?? "")) return false
    if (caller !== undefined && op !== "page.expectAction") return false
    const node = resource === undefined ? undefined : resources.get(resource)
    if (resource !== undefined && !node) return false
    if (op.startsWith("page.") && (panel || (op !== "page.open" && !page))) return false
    if (
      previous &&
      !upgraded &&
      (op === "page.expectScript" || op === "page.expectAction" || op === "popup.expectAction")
    )
      return false
    if (op.startsWith("popup.") && op !== "popup.open" && !panel) return false
    if (cold === "stopped") {
      if (op !== "page.open" && op !== "page.navigate" && op !== "popup.open") return false
      cold = "triggered"
    } else if (
      cold === "triggered" &&
      op !== "background.expectRunning" &&
      op !== "page.expectScript"
    )
      return false

    switch (op) {
      case "keyboard.press":
      case "menu.choose":
      case "clipboard.expectText":
        return false
      case "popup.open":
        if (!page || panel || node?.type !== "Browser.Popup") return false
        panel = resource
        continue
      case "page.expectScript":
        if (installedRequirement(node) !== "page.expectScript") return false
        continue
      case "page.expectAction":
      case "popup.expectAction": {
        const source = op === "page.expectAction" ? caller : panel
        if (!source || node?.type !== "Chrome.WorkerAction" || !node.from?.includes(source))
          return false
        if (caller && installedRequirement(resources.get(caller)) !== "page.expectScript")
          return false
        continue
      }
      case "storage.expect":
      case "storage.expectFields":
        if (node?.type !== "Browser.Storage") return false
        continue
      case "extension.installPrevious":
        if (index !== 0 || !previous) return false
        break
      case "extension.upgrade":
        if (!previous || upgraded || panel) return false
        upgraded = true
        page = false
        break
      case "extension.expectSameId":
        if (!upgraded || sameId) return false
        sameId = true
        break
      case "page.open":
        if (page) return false
        page = true
        break
      case "popup.close":
        panel = undefined
        break
      case "storage.checkpoint":
        checkpoint = true
        break
      case "storage.expectUnchanged":
        if (!checkpoint) return false
        break
      case "background.terminate":
        if (panel) return false
        cold = "stopped"
        break
      case "background.expectRunning":
        if (cold !== "triggered") return false
        cold = undefined
        break
    }
    if (resource !== undefined) return false
  }

  if (status !== "passed") {
    if (status === "blocked" && failedStep === "session") return !steps.length
    if (isOperation(failedStep)) return test.uses.includes(failedStep.split(".")[0] ?? "")
    return (
      status === "failed" &&
      (failedStep === "session" ||
        failedStep === "effect" ||
        failedStep === "trigger" ||
        failedStep === "assertion")
    )
  }
  if (failedStep !== undefined || cold || (previous && !sameId)) return false
  return [test.id, ...(test.covers ?? [])].every((id) => {
    const required = installedRequirement(resources.get(id))
    return required && installedObservation(id, required, scenario)
  })
}
