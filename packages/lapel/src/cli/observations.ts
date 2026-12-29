import { Schema } from "effect"
import {
  ControlKind,
  PageControlKind,
  PopupControlKind,
  TabControlKind,
} from "../testing/controls.ts"
import { PageFaultAction } from "../testing/fault-protocol.ts"
import { BrowserOperation } from "../testing/protocol.ts"
import type { BrowserSession, StepObservation } from "./browser-driver.ts"
import { storageExpectation } from "./journey.ts"
import { VisualReceipt } from "./visual-protocol.ts"

export const Observation = Schema.Struct({
  op: BrowserOperation,
  control: Schema.optionalKey(ControlKind),
  overlay: Schema.optionalKey(Schema.Literal(true)),
  state: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 256 }))),
  visual: Schema.optionalKey(VisualReceipt),
  probe: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  changed: Schema.optionalKey(Schema.Boolean),
  /** Tells one new tab from another within a case. */
  tab: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  fault: Schema.optionalKey(PageFaultAction),
  cached: Schema.optionalKey(Schema.Boolean),
  closed: Schema.optionalKey(Schema.Literal("same-task")),
  resource: Schema.optionalKey(Schema.String),
  caller: Schema.optionalKey(Schema.String),
  reply: Schema.optionalKey(Schema.Literals(["success", "failure"])),
  mode: Schema.Literals(["browser", "native", "fixture"]),
  mechanism: Schema.Literals(["x11", "playwright", "cdp", "webdriver", "bidi", "fixture"]),
})
type Observation = typeof Observation.Type

export const x11 = { mode: "native", mechanism: "x11" } as const
export const fixture = { mode: "fixture", mechanism: "fixture" } as const
export const cdp = { mode: "browser", mechanism: "cdp" } as const
export const playwright = { mode: "browser", mechanism: "playwright" } as const
export const bidi = { mode: "browser", mechanism: "bidi" } as const
export const webdriver = { mode: "browser", mechanism: "webdriver" } as const

// The driver must report the mechanism it actually used. Validate the same
// combinations at the local driver boundary and on a runner's reply.
export function expected(
  target: Exclude<BrowserSession["target"], "safari">,
  op: BrowserOperation,
  installed: boolean,
  control?: ControlKind,
): Exclude<StepObservation, { mode: "blocked" }> | undefined {
  const firefox = target === "firefox"
  if (installed && firefox) return
  if (op.startsWith("newTab."))
    return firefox ? undefined : op === "newTab.fault" ? fixture : playwright
  // A separate CDP capture session can resize a narrow page. The page driver
  // uses the existing Playwright session for the actual capture.
  if (
    installed &&
    op === "page.control" &&
    (control === "screenshot" || control === "expectScreenshot")
  )
    return playwright
  switch (op) {
    case "extension.installPrevious":
    case "extension.upgrade":
    case "extension.expectSameId":
    case "page.control":
    case "popup.control":
    case "page.expectScript":
    case "page.expectAction":
    case "popup.expectAction":
    case "fault.expectInjected":
      return installed ? cdp : undefined
    case "storage.seed":
      return fixture
    case "page.permission":
    case "fixture.service":
    case "page.history":
    case "page.viewport":
    case "page.media":
    case "page.time":
    case "page.fetch":
    case "storage.corrupt":
    case "storage.checkpoint":
    case "fixture.disconnect":
    case "fixture.reconnect":
    case "fault.refuseWrite":
    case "fault.storageUnavailable":
    case "fault.dropReply":
    case "fault.holdReply":
    case "fault.recover":
    case "clock.pause":
    case "clock.advance":
    case "clock.resume":
      return installed ? fixture : undefined
    case "fixture.expectPending":
    case "page.expectActive":
    case "storage.expectUnchanged":
      return installed ? playwright : undefined
    case "storage.expectAll":
    case "storage.expectAbsent":
    case "storage.expectRaw":
      return firefox ? bidi : playwright
    case "keyboard.press":
    case "menu.choose":
    case "clipboard.expectText":
      return installed ? undefined : x11
    case "popup.open":
      return firefox ? x11 : cdp
    case "popup.click":
    case "popup.expectText":
      return firefox ? webdriver : op === "popup.click" ? fixture : cdp
    case "page.open":
    case "page.navigate":
    case "page.selectText":
      return fixture
    case "page.click":
      return firefox ? x11 : playwright
    case "page.expectAttached":
    case "page.expectAbsent":
    case "storage.expect":
    case "storage.expectFields":
      return firefox ? bidi : playwright
    case "page.reload":
    case "page.back":
    case "page.press":
    case "page.expectText":
      return firefox ? undefined : playwright
    case "popup.fault":
      return firefox ? undefined : fixture
    case "popup.expectShortcutSettings":
      return firefox ? bidi : cdp
    case "browser.restart":
    case "browser.restore":
      return installed || firefox ? undefined : cdp
    case "background.expectRunning":
      return installed ? cdp : firefox ? bidi : playwright
    case "popup.close":
    case "background.terminate":
      return firefox ? bidi : cdp
  }
}

const pageControl = Schema.is(PageControlKind)
const popupControl = Schema.is(PopupControlKind)
const tabControl = Schema.is(TabControlKind)
const visualReceipt = Schema.is(VisualReceipt)

function validControl({ op, control, overlay, visual, resource, probe, state }: Observation) {
  if (op !== "page.control" && overlay) return false
  if (
    !(op === "page.control"
      ? pageControl(control)
      : op === "newTab.control"
        ? tabControl(control)
        : popupControl(control))
  )
    return false
  if (
    resource !== undefined &&
    ((control !== "click" && control !== "press") || (op === "page.control" && !overlay))
  )
    return false
  if (control === "screenshot" || control === "expectScreenshot") {
    if (
      !visualReceipt(visual) ||
      (control === "expectScreenshot") !== (visual.baselineSha256 !== undefined)
    )
      return false
  } else if (visual !== undefined) return false
  if (probe === undefined && state === undefined && control === "expectText") return true
  switch (control) {
    case "expectText":
    case "expectValue":
    case "expectChecked":
    case "expectDisabled":
    case "expectSelected":
    case "expectVisible":
    case "expectAbsent":
      return (
        probe !== undefined &&
        state !== undefined &&
        Number.isSafeInteger(probe) &&
        Number.isSafeInteger(state) &&
        probe > 0 &&
        state > 0 &&
        probe <= 256 &&
        state <= 256
      )
    default:
      return probe === undefined && state === undefined
  }
}

// The host numbers a selector and what a passed check read from it. A substring
// match says too little about the text to number it.
const readsText = (op: BrowserOperation) =>
  op === "popup.expectText" || op === "newTab.expectText" || op === "page.expectText"
const readsPresence = (op: BrowserOperation) =>
  op === "newTab.expectAttached" || op === "newTab.expectAbsent"

function validReading({ op, probe, state }: Observation) {
  const count = (value: number | undefined) =>
    value !== undefined && Number.isSafeInteger(value) && value > 0
  if (op === "page.expectAttached" || op === "page.expectAbsent")
    return count(probe) && state === undefined
  if (probe === undefined && state === undefined) return true
  if (!readsText(op) && !readsPresence(op)) return false
  return count(probe) && count(state) && (state ?? 0) <= (readsText(op) ? 256 : 2)
}

function reportsChange(op: BrowserOperation, installed: boolean) {
  return (
    storageExpectation(op) ||
    op === "popup.expectShortcutSettings" ||
    op === (installed ? "page.expectAttached" : "clipboard.expectText")
  )
}

export function validObservation(
  { target, native }: Pick<BrowserSession, "target" | "native">,
  observation: Observation,
  installed = false,
) {
  const { op, mode, mechanism, caller, changed, reply, control, overlay, visual } = observation
  const { tab, fault, cached, closed } = observation
  if (target === "safari") return false
  if ((op === "page.expectAction") !== (caller !== undefined)) return false
  if ((op === "page.expectAction" || op === "popup.expectAction") !== (reply !== undefined))
    return false
  if (changed !== undefined && !reportsChange(op, installed)) return false
  if (op === "popup.expectShortcutSettings" && changed === undefined) return false
  if (tab !== undefined && !op.startsWith("newTab.")) return false
  if ((op === "newTab.fault" || op === "popup.fault") !== (fault !== undefined)) return false
  if ((op === "page.back") !== (cached !== undefined)) return false
  if (
    closed !== undefined &&
    (target !== "chrome" ||
      (op !== "popup.click" &&
        op !== "newTab.click" &&
        !(op === "newTab.control" && control === "click")))
  )
    return false
  // A click that names its command or closes the popup is real input. Others call click().
  const real =
    op === "popup.click" && target === "chrome" && (observation.resource !== undefined || closed)
  const expectedStep = real ? cdp : expected(target, op, installed, control)
  if (!expectedStep || mode !== expectedStep.mode || mechanism !== expectedStep.mechanism)
    return false
  if (mode === "native" && !native) return false
  if (op === "popup.control" || op === "page.control" || op === "newTab.control")
    return validControl(observation)
  if (control !== undefined || overlay !== undefined || visual !== undefined) return false
  return validReading(observation)
}
