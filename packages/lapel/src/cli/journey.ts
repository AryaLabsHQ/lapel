import type { ControlKind } from "../testing/controls.ts"
import type { BrowserStep } from "../testing/protocol.ts"
import type { Observation } from "./observations.ts"

type ControlStep = Extract<BrowserStep, { op: "popup.control" | "page.control" }>
type Step = typeof Observation.Type

// The host assigns short-lived numbers only after a driver assertion succeeds.
// No selector, label, expected value or reversible fingerprint leaves the case.
export function controlObserver() {
  const probes = new Map<string, { probe: number; states: Map<string | boolean, number> }>()
  return (step: ControlStep) => {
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
    let entry = probes.get(key)
    if (!entry) {
      entry = { probe: probes.size + 1, states: new Map() }
      probes.set(key, entry)
    }
    const { probe, states } = entry
    const state = states.get(value) ?? states.size + 1
    states.set(value, state)
    return { ...meta, probe, state }
  }
}

function property(kind: ControlKind) {
  return kind === "expectAbsent" ? "expectVisible" : kind
}

// A runner cannot reuse an alias for a different surface or input property.
// Aliases are assigned in encounter order, independently for each case.
export function probeValidator() {
  const probes = new Map<number, { key: string; max: number; visible?: number }>()
  return ({ op, control, overlay, probe, state }: Step) => {
    if (!control || !probe || !state) return true
    const key = JSON.stringify([op, overlay, property(control)])
    const entry = probes.get(probe) ?? { key, max: 0 }
    if (entry.key !== key || probe > probes.size + 1 || state > entry.max + 1) return false
    if (control !== "expectText" && control !== "expectValue" && state > 2) return false
    if (control === "expectVisible" || control === "expectAbsent") {
      const visible = control === "expectVisible" ? state : 3 - state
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
  let readings = new Map<number, number>()
  let before = new Map<number, number>()
  let input: Step | undefined
  for (const step of steps) {
    const { op, control, resource, probe, state } = step
    if (input && step.changed && storageExpectation(op))
      return { trigger: input.op, input: input.control, outcome: op }
    if (control) {
      if (!isInput(control)) {
        if (probe && state) {
          if (
            input &&
            input.op === op &&
            input.overlay === step.overlay &&
            before.has(probe) &&
            before.get(probe) !== state
          )
            return { trigger: input.op, input: input.control, outcome: op, assertion: control }
          readings.set(probe, state)
        }
        continue
      }
    } else if (
      op === "fixture.expectPending" ||
      op === "fault.expectInjected" ||
      op === "storage.checkpoint" ||
      op === "storage.expectUnchanged" ||
      storageExpectation(op) ||
      op === "page.expectActive" ||
      op === "page.expectScript" ||
      op === "page.expectAttached" ||
      op === "page.expectAbsent" ||
      op === "popup.expectText" ||
      op === "newTab.expectText" ||
      op === "newTab.expectAttached" ||
      op === "newTab.expectAbsent"
    )
      continue
    input = (control === "click" || control === "press") && resource === id ? step : undefined
    before = readings
    readings = new Map()
  }
}
