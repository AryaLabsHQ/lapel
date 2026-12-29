import { Schema } from "effect"
import { isFaultArm } from "../testing/fault-protocol.ts"
import { BrowserOperation } from "../testing/protocol.ts"
import type { Inspection } from "./change-select.ts"
import {
  commandJourney,
  isInput,
  probeValidator,
  showsPage,
  storageExpectation,
} from "./journey.ts"
import { automaticJourney, automaticOverlayJourney } from "./page-journey.ts"
import type { TestRef } from "./protocol.ts"
import type { TestReceipt } from "./tests.ts"

type Scenario = NonNullable<TestReceipt["scenarios"]>[number]
type Node = Inspection["nodes"][number]
type Resource = Pick<Node, "id" | "type" | "automatic" | "from" | "role"> &
  Partial<Pick<Node, "uses">>
export type Resources = ReadonlyMap<string, Resource>

export function installationResources(nodes: readonly Resource[]): Resources {
  return new Map(nodes.map((node) => [node.id, node]))
}

// Check both the input before dispatch and the runner's claim against the
// selected case and the actual command edge on its installed host.
export function validCommand(
  resources: Resources,
  test: TestRef,
  command: string,
  source:
    | { panel: string | undefined }
    | { newTab: string | undefined }
    | { scripts: ReadonlySet<string> },
) {
  const [host] = command.split("/")
  if (
    !host ||
    !test.covers?.includes(command) ||
    !resources.get(host)?.uses?.some((edge) => edge.id === command)
  )
    return false
  const { type, role } = resources.get(command) ?? {}
  // An input can run an automatic command too, but never a subscription or a mount service.
  if (role === "subscription" || role === "service") return false
  if ("panel" in source) return source.panel === host && type === "Browser.PopupCommand"
  if ("newTab" in source) return source.newTab === host && type === "Chrome.NewTabCommand"
  return source.scripts.has(host) && type === "Chrome.ContentCommand"
}

export function installedRequirement(node: Resource | undefined) {
  switch (node?.type) {
    case "Chrome.Worker":
      return "worker.run"
    case "Chrome.WorkerAction":
      return "worker.action"
    case "Browser.PopupCommand":
      if (node.role === "service") return
      return node.role ? "popup.automatic" : "popup.command"
    case "Chrome.ContentCommand":
      if (node.role === "service") return
      return node.role ? "overlay.automatic" : "overlay.command"
    case "Browser.ContentScript":
      // A main-world script has no trace hooks, so nothing can show that it ran.
      return node.automatic && !("world" in node.automatic) ? "page.expectScript" : undefined
    case "Browser.Popup":
      return "popup.open"
    case "Chrome.NewTab":
      return "newTab.open"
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
  const steps = currentSteps(scenario)
  if (required === "popup.command" || required === "overlay.command")
    return commandJourney(id, steps)
  if (required === "popup.automatic" || required === "overlay.automatic") {
    const journey = required === "popup.automatic" ? automaticJourney : automaticOverlayJourney
    const found = journey(id, steps)
    return (
      found && {
        trigger: found.trigger,
        outcome: found.outcome,
        ...("followed" in found && { followed: found.followed }),
      }
    )
  }
  let panel: string | undefined
  let preview = false
  // A probe can only use the baseline sampled before its trigger. Rechecking a
  // script after a popup, direct call or seed does not sample a new document.
  let baseline: "document" | "click" | undefined
  let script: string | undefined
  let terminated = false
  let tab = false
  let trigger: BrowserOperation | undefined
  let reply:
    | { action: string; caller: string; outcome: BrowserOperation; reply: "success" | "failure" }
    | undefined
  for (const step of steps) {
    const { op, resource, caller, changed, control, fault, reply: resultTag } = step
    if (control === "preview") preview = true
    if (control === "endPreview") preview = false
    if (op === "background.terminate") terminated = true
    if (op.startsWith("newTab.")) {
      if (terminated && (op === "newTab.open" || op === "newTab.reload")) trigger = op
      if (op === "newTab.open" && resource === id) tab = true
      if (
        required === "newTab.open" &&
        tab &&
        (op === "newTab.expectText" ||
          op === "newTab.expectAttached" ||
          (op === "newTab.control" && !!control && showsPage(control)))
      )
        return { outcome: op }
      // Another document's input or startup cannot be credited to this page's script.
      if (
        op === "newTab.open" ||
        op === "newTab.reload" ||
        op === "newTab.leave" ||
        op === "newTab.click" ||
        op === "newTab.fill" ||
        op === "newTab.fillRecovery" ||
        (op === "newTab.control" && !!control && isInput(control))
      ) {
        script = undefined
        baseline = undefined
      }
    } else if (
      op === "page.open" ||
      op === "page.navigate" ||
      op === "page.reload" ||
      op === "page.back" ||
      op === "popup.open"
    ) {
      if (terminated) trigger = op
      panel = op === "popup.open" ? resource : undefined
      script = undefined
      // Chrome can restore the earlier page as it was, without starting its script again.
      baseline = op === "popup.open" || op === "page.back" ? undefined : "document"
    } else if (op === "background.expectRunning" && trigger && required === "worker.run") {
      return { trigger, outcome: op }
    } else if (op === "popup.close") {
      panel = undefined
      baseline = undefined
    } else if (op === "page.expectScript") {
      script = resource
    } else if (op === "popup.click") {
      baseline = preview ? undefined : "click"
    } else if (control) {
      if (isInput(control)) {
        baseline =
          !preview && panel && (control === "click" || control === "press") ? "click" : undefined
        if (!preview && required === "page.expectScript" && resource?.startsWith(`${id}/`)) {
          const journey = commandJourney(resource, steps)
          if (journey) return journey
        }
      } else if (!preview && required === "popup.open" && panel === id && showsPage(control))
        return { outcome: op, assertion: control }
    } else if (
      op === "storage.seed" ||
      op === "storage.corrupt" ||
      op === "fixture.service" ||
      op === "fixture.disconnect" ||
      op === "fixture.reconnect" ||
      op === "fault.recover" ||
      op.startsWith("clock.") ||
      isFaultArm(op) ||
      (fault !== undefined && fault !== "expect") ||
      op === "page.press" ||
      op === "page.permission" ||
      op === "page.history" ||
      op === "page.fetch" ||
      op === "page.viewport" ||
      op === "page.media" ||
      op === "page.time"
    ) {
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
    } else if (op === "popup.expectText" && !preview && required === "popup.open" && panel === id) {
      return { outcome: op }
    } else if (changed === true) {
      const storage = storageExpectation(op)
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
  const owner = installedRequirement(resources.get(test.id))
  if (
    owner !== "worker.run" &&
    owner !== "page.expectScript" &&
    owner !== "popup.open" &&
    owner !== "newTab.open"
  )
    return false
  const validProbe = probeValidator()
  const scripts = new Set<string>()
  let preview = false
  let upgraded = false
  let sameId = false
  // Pages behind the current one, which page.back can return to.
  let depth = 0
  let panel: string | undefined
  let tabs = 0
  let checkpoint = false
  let faults = 0
  let confirmed = 0
  let refusals = 0
  let refused = 0
  let paused = false
  let online: boolean | undefined
  let cold: "stopped" | "triggered" | undefined
  for (const [index, step] of steps.entries()) {
    const { op, resource, caller, control, visual, fault } = step
    if (
      visual?.matched === false &&
      (index !== steps.length - 1 || status !== "failed" || failedStep !== op)
    )
      return false
    if (!test.uses.includes(op.split(".")[0] ?? "")) return false
    if (caller !== undefined && op !== "page.expectAction") return false
    const node = resource === undefined ? undefined : resources.get(resource)
    if (resource !== undefined && !node) return false
    if (
      op.startsWith("page.") &&
      ((panel &&
        op !== "page.fetch" &&
        op !== "page.expectActive" &&
        op !== "page.expectAttached" &&
        op !== "page.expectAbsent" &&
        op !== "page.expectText") ||
        (op !== "page.open" && !depth))
    )
      return false
    if (
      previous &&
      !upgraded &&
      (op === "page.expectScript" || op === "page.expectAction" || op === "popup.expectAction")
    )
      return false
    if (
      op.startsWith("popup.") &&
      op !== "popup.open" &&
      (!panel || (preview && op !== "popup.control"))
    )
      return false
    if (cold === "stopped") {
      if (
        op !== "page.open" &&
        op !== "page.navigate" &&
        op !== "page.reload" &&
        op !== "page.back" &&
        op !== "popup.open" &&
        op !== "newTab.open" &&
        op !== "newTab.reload"
      )
        return false
      cold = "triggered"
    } else if (
      cold === "triggered" &&
      op !== "background.expectRunning" &&
      op !== "page.expectScript"
    )
      return false

    if (previous && !upgraded && (op.startsWith("fault.") || op.startsWith("clock.") || fault))
      return false
    if (fault === "refuse") refusals++
    if (fault === "expect" && ++refused > refusals) return false
    if (fault === "recover" && !refusals) return false
    if (isFaultArm(op)) faults++
    if (op === "fault.expectInjected" && ++confirmed > faults) return false
    if (op === "fault.recover" && !faults) return false
    if (op.startsWith("clock.")) {
      if (paused !== (op !== "clock.pause")) return false
      paused = op !== "clock.resume"
    }
    if (op === "fixture.disconnect" || op === "fixture.reconnect") {
      if (online === (op === "fixture.reconnect")) return false
      online = op === "fixture.reconnect"
    }
    if (op === "fixture.expectPending" && online === false) return false

    if (op.startsWith("newTab.") && op !== "newTab.open" && !tabs) return false

    switch (op) {
      case "newTab.open":
        if (panel || node?.type !== "Chrome.NewTab") return false
        tabs++
        continue
      case "newTab.close":
      case "newTab.leave":
        tabs--
        break
      case "newTab.click":
        if (step.closed) tabs--
        break
      case "newTab.control":
        if (!validProbe(step)) return false
        if (step.closed) tabs--
        break
      case "popup.click":
        if (resource !== undefined && !validCommand(resources, test, resource, { panel }))
          return false
        if (step.closed) panel = undefined
        continue
      case "keyboard.press":
      case "menu.choose":
      case "clipboard.expectText":
        return false
      case "popup.open":
        if (!depth || panel || node?.type !== "Browser.Popup") return false
        panel = resource
        continue
      case "page.expectScript":
        if (!resource || installedRequirement(node) !== "page.expectScript") return false
        scripts.add(resource)
        continue
      case "popup.control":
      case "page.control": {
        if (!control || !validProbe(step)) return false
        if (control === "preview" || control === "endPreview") {
          if (preview === (control === "preview")) return false
          preview = !preview
        }
        if (resource === undefined) continue
        if (
          preview ||
          (previous && !upgraded) ||
          (control !== "click" && control !== "press") ||
          (op === "page.control" && !step.overlay) ||
          !validCommand(resources, test, resource, op === "popup.control" ? { panel } : { scripts })
        )
          return false
        continue
      }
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
        if (!previous || upgraded || panel || tabs) return false
        upgraded = true
        scripts.clear()
        depth = 0
        break
      case "extension.expectSameId":
        if (!upgraded || sameId) return false
        sameId = true
        break
      case "page.open":
        if (depth) return false
        depth = 1
        break
      case "page.navigate":
        depth++
        scripts.clear()
        break
      case "page.back":
        if (--depth < 1) return false
        scripts.clear()
        break
      case "page.reload":
        scripts.clear()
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
  // Every injected fault needs an observation. Recovery alone cannot show that it fired.
  if (failedStep !== undefined || preview || cold || (previous && !sameId)) return false
  if (faults !== confirmed || refusals !== refused) return false
  return missingOutcome(scenario, test, resources) === undefined
}

// Inspect completed observations only. A missing result explains a failed claim,
// but a failed case never contributes evidence to verification.
export function missingOutcome(scenario: Scenario, test: TestRef, resources: Resources) {
  const completed = { ...scenario, status: "passed" } as const
  return [test.id, ...(test.covers ?? [])].find((id) => {
    const required = installedRequirement(resources.get(id))
    return !required || !installedObservation(id, required, completed)
  })
}
