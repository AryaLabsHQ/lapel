import { Schema } from "effect"
import { BrowserOperation } from "../testing/protocol.ts"
import type { BrowserSession, StepObservation } from "./browser-driver.ts"

export const Observation = Schema.Struct({
  op: BrowserOperation,
  probe: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  changed: Schema.optionalKey(Schema.Boolean),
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
): Exclude<StepObservation, { mode: "blocked" }> | undefined {
  const firefox = target === "firefox"
  if (installed && firefox) return
  switch (op) {
    case "extension.installPrevious":
    case "extension.upgrade":
    case "extension.expectSameId":
    case "page.expectScript":
    case "page.expectAction":
    case "popup.expectAction":
      return installed ? cdp : undefined
    case "storage.seed":
    case "storage.checkpoint":
      return installed ? fixture : undefined
    case "storage.expectRaw":
    case "storage.expectUnchanged":
      return installed ? playwright : undefined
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
    case "background.expectRunning":
      return installed ? cdp : firefox ? bidi : playwright
    case "popup.close":
    case "background.terminate":
      return firefox ? bidi : cdp
  }
}

export function validObservation(
  { target, native }: Pick<BrowserSession, "target" | "native">,
  { op, mode, mechanism, probe, caller, changed, reply }: Observation,
  installed = false,
) {
  if (target === "safari") return false
  if ((op === "page.expectAction") !== (caller !== undefined)) return false
  if ((op === "page.expectAction" || op === "popup.expectAction") !== (reply !== undefined))
    return false
  if (
    changed !== undefined &&
    (!installed ||
      (op !== "page.expectAttached" &&
        op !== "storage.expect" &&
        op !== "storage.expectFields" &&
        op !== "storage.expectRaw"))
  )
    return false
  const expectedStep = expected(target, op, installed)
  if (!expectedStep || mode !== expectedStep.mode || mechanism !== expectedStep.mechanism)
    return false
  if (mode === "native" && !native) return false
  return op === "page.expectAttached" || op === "page.expectAbsent"
    ? probe !== undefined && Number.isSafeInteger(probe) && probe > 0
    : probe === undefined
}
