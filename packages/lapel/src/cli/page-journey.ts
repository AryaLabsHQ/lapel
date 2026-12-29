import type { ControlKind } from "../testing/controls.ts"
import type { BrowserOperation } from "../testing/protocol.ts"
import { type Resources, validCommand } from "./installed-proof.ts"
import { isInput, storageExpectation, surface } from "./journey.ts"
import type { Observation } from "./observations.ts"
import type { TestRef } from "./protocol.ts"

type Step = typeof Observation.Type

export const isExpectation = (step: Step) =>
  step.control
    ? !isInput(step.control)
    : step.op.includes(".expect") || step.op === "storage.checkpoint" || step.fault === "expect"

/** Follow which extension page each step acts on. */
export function extensionPages() {
  let popup: string | undefined
  const tabs = new Map<number, string>()
  // Restored tabs get new numbers, so any number not opened by the case itself is one of them.
  let restored: string | undefined
  return {
    of({ op, tab }: Pick<Step, "op" | "tab">) {
      if (surface(op) === "popup") return popup
      if (surface(op) !== "newTab" || tab === undefined) return
      return tabs.get(tab) ?? restored
    },
    after({ op, resource, tab, closed }: Step) {
      if (op === "popup.open") popup = resource
      else if (op === "popup.close" || (surface(op) === "popup" && closed)) popup = undefined
      else if (op === "newTab.open" && tab !== undefined && resource) tabs.set(tab, resource)
      else if (op === "newTab.close" || op === "newTab.leave" || closed) tabs.delete(tab ?? 0)
      else if (op === "browser.restart" || op === "browser.restore") {
        popup = undefined
        tabs.clear()
        restored = op === "browser.restore" ? resource : undefined
      }
    },
  }
}

// One selector's identity within the case. Web page numbers come from the driver,
// extension page numbers from the host. Every tab of the new tab page shares those.
function reading({ op, probe, state, tab }: Step) {
  if (probe === undefined) return
  if (op === "page.expectAttached" || op === "page.expectAbsent")
    return { key: `page:present:${probe}`, value: op === "page.expectAttached" ? 1 : 0 }
  if (state === undefined) return
  if (surface(op) === "page") return { key: `page:${probe}`, value: state }
  return { key: `extension:${probe}:${tab}`, value: state, selector: probe }
}

/** An input that names a command must name one its open page declares and the case covers. */
export function validInput(
  resources: Resources,
  test: TestRef,
  page: string | undefined,
  step: Pick<Step, "op" | "resource">,
) {
  const { op, resource } = step
  return (
    resource !== undefined &&
    validCommand(
      resources,
      test,
      resource,
      surface(op) === "popup" ? { panel: page } : { newTab: page },
    )
  )
}

const closes = (op: BrowserOperation) =>
  op === "popup.close" || op === "newTab.close" || op === "newTab.leave" || op === "newTab.reload"

// Preparing the next dialog answer or refusal changes nothing the page shows.
const prepares = (step: Step) => step.op === "newTab.dialog" || step.fault === "refuse"

/** Why a passed case that covers a command earned it no credit. */
export type InputProblem =
  | "unnamed"
  | "unchecked"
  | "unchanged"
  | "incomparable"
  | "no-earlier-check"
  | "checked-before-opening"
  | "closed"

/**
 * Credit a command of an extension page with the first change found after its named input.
 * Anything else that could have caused the change ends the search. Closing the page and
 * opening it again leaves only a changed stored value as proof.
 */
export function followInput(id: string, steps: readonly Step[]) {
  const [host] = id.split("/")
  const pages = extensionPages()
  let readings = new Map<string, number>()
  let before = new Map<string, number>()
  const read = new Set<string>()
  let input: Step | undefined
  let closed = false
  let problem: InputProblem = "unnamed"
  for (const step of steps) {
    const { op, control, resource, changed, tab } = step
    if (isExpectation(step)) {
      const current = reading(step)
      if (input) {
        const evidence = {
          trigger: input.op,
          ...(input.control && { input: input.control }),
          outcome: op,
          mode: input.mode,
        }
        if (changed && storageExpectation(op)) return { evidence }
        const native = op !== "clipboard.expectText" || step.mode === "native"
        if (
          changed &&
          !closed &&
          native &&
          (op === "clipboard.expectText" || op === "popup.expectShortcutSettings")
        )
          return { evidence }
        const own =
          surface(op) === "page" || (surface(op) === surface(input.op) && tab === input.tab)
        const earlier = current && before.get(current.key)
        if (!closed && own && earlier !== undefined && earlier !== current?.value)
          return { evidence: { ...evidence, ...(control && { assertion: control }) } }
        if (changed !== undefined) problem = "unchanged"
        else if (closed) problem = "closed"
        else if (own && !current) problem = "incomparable"
        else if (own && current && earlier === undefined)
          problem = read.has(current.key) ? "checked-before-opening" : "no-earlier-check"
        else problem = "unchanged"
      }
      if (current) {
        readings.set(current.key, current.value)
        read.add(current.key)
      }
      continue
    }
    const page = pages.of(step)
    pages.after(step)
    if (prepares(step)) {
      input = undefined
      continue
    }
    const named =
      resource === id &&
      page === host &&
      (op === "popup.click" ||
        op === "newTab.click" ||
        ((op === "popup.control" || op === "newTab.control") &&
          (control === "click" || control === "press")))
    if (named) {
      input = step
      closed = step.closed !== undefined
      before = readings
      problem = "unchecked"
    } else if (input && closes(op) && surface(op) === surface(input.op) && tab === input.tab)
      closed = true
    // The same page has to be gone before opening it again says anything about what it stored.
    else if (
      !input ||
      !closed ||
      resource !== host ||
      op !== (surface(input.op) === "popup" ? "popup.open" : "newTab.open")
    )
      input = undefined
    readings = new Map()
  }
  return { problem }
}

export const inputJourney = (id: string, steps: readonly Step[]) => followInput(id, steps).evidence

// Presence alone can be true of any page. A read value has to come from the page's own code:
// Lapel's pages start with an empty root element.
const readsValue = ({ op, control }: Step) =>
  control
    ? control === "expectText" ||
      control === "expectValue" ||
      control === "expectChecked" ||
      control === "expectSelected" ||
      control === "expectDisabled"
    : op === "popup.expectText" || op === "newTab.expectText"

// A first value can come from the page's initial state or from its own first read. One that
// changes with a seeded store while the page is open shows the page following that store.
function followed() {
  let shown = new Map<string, number>()
  let before = new Map<string, number>()
  return {
    seed() {
      before = shown
      shown = new Map()
    },
    reset() {
      before = new Map()
      shown = new Map()
    },
    changed(step: Step) {
      const current = reading(step)
      if (!current || !readsValue(step)) return false
      shown.set(current.key, current.value)
      const earlier = before.get(current.key)
      return earlier !== undefined && earlier !== current.value
    },
  }
}

export type AutomaticProblem = "unchecked" | "no-value"

/**
 * Credit work a page does by itself with a result seen after it opened and before any input.
 * Prefer a value that followed a seeded change.
 */
export function followAutomatic(id: string, steps: readonly Step[]) {
  const [host] = id.split("/")
  const pages = extensionPages()
  let readings = new Map<string, number>()
  let before = new Map<string, number>()
  let opened: Step | undefined
  let seeded = false
  const values = followed()
  let problem: AutomaticProblem = "unchecked"
  let found: ReturnType<typeof evidence> | undefined
  const evidence = (from: Step, { op, control }: Step) => ({
    trigger: from.op,
    outcome: op,
    ...(control && { assertion: control }),
    mode: from.mode,
  })
  for (const step of steps) {
    const { op, changed, tab } = step
    if (isExpectation(step)) {
      const current = reading(step)
      if (opened) {
        const own = pages.of(step) === host && (surface(op) === "popup" || tab === opened.tab)
        if (own && values.changed(step))
          return { evidence: { ...evidence(opened, step), followed: "storage.seed" as const } }
        problem = "no-value"
        const earlier = current && before.get(current.key)
        if (
          (own && readsValue(step)) ||
          (changed && !seeded && storageExpectation(op)) ||
          (surface(op) === "page" && earlier !== undefined && earlier !== current?.value)
        )
          found ??= evidence(opened, step)
      }
      if (current) readings.set(current.key, current.value)
      continue
    }
    const page = pages.of(step)
    pages.after(step)
    if (op === "storage.seed") {
      seeded = true
      readings = new Map()
      before = new Map()
      values.seed()
      continue
    }
    if (prepares(step)) continue
    const opens =
      ((op === "popup.open" || op === "newTab.open") && step.resource === host) ||
      (op === "newTab.reload" && page === host)
    opened = opens ? step : undefined
    seeded = false
    before = readings
    readings = new Map()
    values.reset()
  }
  return found ? { evidence: found } : { problem }
}

export const automaticJourney = (id: string, steps: readonly Step[]) =>
  followAutomatic(id, steps).evidence

/** An overlay's page runs with the document, once its script is confirmed there. */
export function automaticOverlayJourney(id: string, steps: readonly Step[]) {
  const [host] = id.split("/")
  let opened: Step | undefined
  let running = false
  let seeded = false
  const values = followed()
  let found:
    | {
        trigger: BrowserOperation
        outcome: BrowserOperation
        mode: "browser"
        assertion?: ControlKind
      }
    | undefined
  for (const step of steps) {
    const { op, control, resource, changed, overlay } = step
    if (op === "page.open" || op === "page.navigate" || op === "page.reload") {
      opened = step
      running = false
      seeded = false
      values.reset()
    } else if (op === "page.expectScript") running ||= resource === host
    else if (op === "storage.seed") {
      seeded = true
      values.seed()
    } else if (!isExpectation(step)) opened = undefined
    else if (opened && running) {
      const evidence = {
        trigger: opened.op,
        outcome: op,
        mode: "browser" as const,
        ...(control && { assertion: control }),
      }
      if (overlay && values.changed(step)) return { ...evidence, followed: "storage.seed" as const }
      if ((overlay && readsValue(step)) || (changed && !seeded && storageExpectation(op)))
        found ??= evidence
    }
  }
  return found
}

const edits = (step: Step) =>
  step.op === "popup.click" ||
  step.op === "newTab.click" ||
  step.op === "newTab.fill" ||
  ((step.op === "popup.control" || step.op === "newTab.control") &&
    !!step.control &&
    ["click", "press", "type", "fill", "drag", "pointerUp"].includes(step.control))

/** How the page went away: in the task of the click itself, or in the next operation. */
export type Departure = "same-task" | "next-step"

export type PersistenceProblem = "not-left" | "left-later" | "unchanged"

/**
 * Find an input of this page that was followed at once by leaving it, and what survived: a
 * changed stored value, or a value on the reopened page that differs from the one before.
 */
export function followPersistence(page: string, steps: readonly Step[]) {
  const pages = extensionPages()
  const shown = new Map<number, number>()
  let before = new Map<number, number>()
  let edited: Step | undefined
  let left: { trigger: BrowserOperation; closed: Departure } | undefined
  let reopened = false
  let changedPage = false
  let problem: PersistenceProblem | undefined
  let found: { trigger: BrowserOperation; closed: Departure; outcome: BrowserOperation } | undefined
  for (const step of steps) {
    const { op, changed } = step
    if (isExpectation(step)) {
      const current = reading(step)
      let content = false
      if (current?.selector !== undefined && pages.of(step) === page && readsValue(step)) {
        const earlier = before.get(current.selector)
        content = reopened && earlier !== undefined && earlier !== current.value
        shown.set(current.selector, current.value)
      }
      if (left && (content || (changed && storageExpectation(op)))) {
        found = { ...left, outcome: op }
        if (left.closed === "same-task") return { evidence: found }
      }
      edited = undefined
      continue
    }
    const current = pages.of(step)
    pages.after(step)
    const quits = op === "browser.restart" || op === "browser.restore"
    if (edits(step) && current === page) {
      edited = step
      left = step.closed && { trigger: op, closed: step.closed }
      if (left) problem = "unchanged"
      reopened = false
      changedPage = true
      before = new Map(shown)
    } else if (
      edited &&
      !edited.closed &&
      (quits || (closes(op) && surface(op) === surface(edited.op) && step.tab === edited.tab))
    ) {
      left = { trigger: edited.op, closed: "next-step" }
      problem = "unchanged"
      reopened = op === "newTab.reload" || op === "browser.restore"
      edited = undefined
    } else {
      if (changedPage && (quits || (closes(op) && current === page))) problem ??= "left-later"
      edited = undefined
      if ((op === "popup.open" || op === "newTab.open") && step.resource === page) reopened = true
      // The page is already gone. Only opening it, a fixture or a restart may come before the check.
      else if (op !== "popup.close" && op !== "page.open" && surface(op) !== "browser")
        left = undefined
    }
  }
  if (found) return { evidence: found }
  return { problem: problem ?? (changedPage ? ("not-left" as const) : undefined) }
}

export const persistenceJourney = (page: string, steps: readonly Step[]) =>
  followPersistence(page, steps).evidence

/** Find a confirmed refusal of a write this page made. */
export function followRefusal(page: string, steps: readonly Step[]) {
  const pages = extensionPages()
  const refused = new Set<string>()
  let tried = false
  for (const step of steps) {
    const { op, fault, tab } = step
    const key = `${surface(op)}:${tab}`
    if (fault === "refuse" && pages.of(step) === page) {
      refused.add(key)
      tried = true
    }
    if (fault === "recover") refused.delete(key)
    if (fault === "expect" && refused.has(key)) return { evidence: { outcome: op } }
    pages.after(step)
  }
  return { problem: tried ? ("unconfirmed" as const) : undefined }
}

export const refusalJourney = (page: string, steps: readonly Step[]) =>
  followRefusal(page, steps).evidence
