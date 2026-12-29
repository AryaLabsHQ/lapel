import type { ControlKind } from "../testing/controls.ts"
import type { BrowserStep } from "../testing/protocol.ts"
import type { Observation } from "./observations.ts"

type ControlStep = Extract<BrowserStep, { op: "popup.control" | "page.control" | "newTab.control" }>
type ReadingStep = Extract<
  BrowserStep,
  {
    op:
      | "popup.expectText"
      | "newTab.expectText"
      | "newTab.expectAttached"
      | "newTab.expectAbsent"
      | "page.expectText"
  }
>
type Step = typeof Observation.Type

// The host assigns short-lived numbers only after a driver assertion succeeds.
// No selector, label, expected value or reversible fingerprint leaves the case.
export function controlObserver() {
  const probes = new Map<string, { probe: number; states: Map<string | boolean, number> }>()
  function reading(key: string, value: string | boolean) {
    let entry = probes.get(key)
    if (!entry) {
      entry = { probe: probes.size + 1, states: new Map() }
      probes.set(key, entry)
    }
    const { probe, states } = entry
    const state = states.get(value) ?? states.size + 1
    states.set(value, state)
    return { probe, state }
  }

  function control(step: ControlStep) {
    const { control } = step
    const { kind } = control
    const host = step.op === "page.control" ? step.host : undefined
    const meta = {
      control: kind,
      ...(host !== undefined && { overlay: true as const }),
      ...("command" in control && control.command && { resource: control.command }),
    }
    if (!("locator" in control)) return meta
    let value: string | boolean
    switch (kind) {
      case "expectText":
        if (control.contains) return meta
        value = control.text
        break
      case "expectValue":
      case "expectChecked":
      case "expectDisabled":
      case "expectSelected":
        value = control.value
        break
      case "expectVisible":
      case "expectAbsent":
        value = kind === "expectVisible"
        break
      default:
        return meta
    }
    const { locator } = control
    const key = JSON.stringify([
      step.op,
      host,
      property(kind),
      "selector" in locator ? [locator.selector] : [locator.role, locator.name, !!locator.contains],
    ])
    return { ...meta, ...reading(key, value) }
  }

  const pageTexts = new Map<number, Map<string, number>>()
  /** Number what a passed text or presence check read. The driver knows the web page's document. */
  function read(step: ReadingStep, probe?: number) {
    if ("text" in step && step.contains) return {}
    if (step.op === "page.expectText") {
      if (probe === undefined) return {}
      const states = pageTexts.get(probe) ?? new Map<string, number>()
      pageTexts.set(probe, states)
      const state = states.get(step.text) ?? states.size + 1
      states.set(step.text, state)
      return { state }
    }
    const text = "text" in step
    const key = JSON.stringify([text ? step.op : "newTab.presence", step.selector])
    return reading(key, text ? step.text : step.op === "newTab.expectAttached")
  }
  return Object.assign(control, { read })
}

function property(kind: ControlKind) {
  return kind === "expectAbsent" ? "expectVisible" : kind
}

// A runner cannot reuse an alias for a different surface or input property.
// Aliases are assigned in encounter order, independently for each case.
export function probeValidator() {
  const probes = new Map<number, { key: string; max: number; visible?: number }>()
  return ({ op, control, overlay, probe, state }: Step) => {
    if (!probe || !state) return true
    // The driver numbers selectors of the web page itself, together with its presence checks.
    if (op === "page.expectText") return true
    const presence =
      op === "newTab.expectAttached" || op === "newTab.expectAbsent" ? "newTab.presence" : op
    const key = JSON.stringify([presence, overlay, control && property(control)])
    const entry = probes.get(probe) ?? { key, max: 0 }
    if (entry.key !== key || probe > probes.size + 1 || state > entry.max + 1) return false
    if (
      state > 2 &&
      op !== "popup.expectText" &&
      op !== "newTab.expectText" &&
      control !== "expectText" &&
      control !== "expectValue"
    )
      return false
    const present = control === "expectVisible" || op === "newTab.expectAttached"
    if (present || control === "expectAbsent" || op === "newTab.expectAbsent") {
      const visible = present ? state : 3 - state
      if (entry.visible !== undefined && entry.visible !== visible) return false
      entry.visible = visible
    }
    entry.max = Math.max(entry.max, state)
    probes.set(probe, entry)
    return true
  }
}

export function isInput(kind: ControlKind) {
  return !kind.startsWith("expect") && kind !== "screenshot"
}

/** A passed check that the page shows something. Its absence, or a picture of it, says less. */
export function showsPage(kind: ControlKind) {
  return kind.startsWith("expect") && kind !== "expectAbsent" && kind !== "expectScreenshot"
}

/** Where a step acts: the web page, the popup or a new tab. */
export const surface = (op: Step["op"]) => op.slice(0, op.indexOf("."))

export function storageExpectation(op: Step["op"]) {
  return (
    op === "storage.expect" ||
    op === "storage.expectFields" ||
    op === "storage.expectRaw" ||
    op === "storage.expectAll" ||
    op === "storage.expectAbsent"
  )
}

// A journey associates a declared command with an input, never an internal
// dispatch. Only an exact before/after pair or a new storage match counts.
export function commandJourney(id: string, steps: readonly Step[]) {
  let readings = new Map<string, number>()
  let before = new Map<string, number>()
  let input: Step | undefined
  const [host] = id.split("/")
  for (const step of steps) {
    const { op, control, resource, probe, state, tab } = step
    const key = `${probe}:${tab}`
    if (input && step.changed && (storageExpectation(op) || op === "popup.expectShortcutSettings"))
      return { trigger: input.op, input: input.control, outcome: op }
    if (control) {
      if (!isInput(control)) {
        if (probe && state) {
          if (
            input &&
            surface(input.op) === surface(op) &&
            input.overlay === step.overlay &&
            before.has(key) &&
            before.get(key) !== state
          )
            return { trigger: input.op, input: input.control, outcome: op, assertion: control }
          readings.set(key, state)
        }
        continue
      }
    } else if (
      op === "fixture.expectPending" ||
      op === "fault.expectInjected" ||
      op === "storage.checkpoint" ||
      op === "storage.expectUnchanged" ||
      storageExpectation(op) ||
      op === "popup.expectShortcutSettings" ||
      step.fault === "expect" ||
      op === "page.expectActive" ||
      op === "page.expectText" ||
      op === "page.expectScript" ||
      op === "page.expectAttached" ||
      op === "page.expectAbsent" ||
      op === "popup.expectText" ||
      op === "newTab.expectText" ||
      op === "newTab.expectAttached" ||
      op === "newTab.expectAbsent"
    )
      continue
    // A page that closed itself in the click's own task can be opened again to read what it stored.
    if (input?.closed && (op === "popup.close" || (op === "popup.open" && resource === host)))
      continue
    input =
      (control === "click" || control === "press" || op === "popup.click") && resource === id
        ? step
        : undefined
    before = readings
    readings = new Map()
  }
}
