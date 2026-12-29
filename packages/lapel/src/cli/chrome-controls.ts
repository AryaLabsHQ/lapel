import type { CDPSession, Keyboard } from "playwright"
import type { Control, TabControl } from "../testing/controls.ts"
import { clickAndClose } from "./chrome-closing.ts"
import { observeControl } from "./chrome-controls-observe.ts"
import type { ChromeTarget } from "./chrome-target.ts"
import { BrowserFailure } from "./failure.ts"
import {
  type DocumentSearch,
  findControl,
  findOverlayHost,
  type PageScope,
} from "./overlay-controls-scope.ts"
import { ToolbarClosed } from "./test-chrome.ts"

type Session = Pick<CDPSession, "send"> & {
  /** A tab takes key chords, which need Playwright's own keyboard. */
  readonly keyboard?: Keyboard
  /** Set when this target can confirm that a click closed it. */
  readonly closing?: ChromeTarget
  readonly search?: DocumentSearch
  preview?(options: Extract<Control, { kind: "preview" }>): Promise<void>
  endPreview?(): Promise<void>
}

// Only retry observations. Input dispatched to a target can never be
// repeated safely, even when the next observation fails.
export async function waitForControl<T>(inspect: () => Promise<T>, timeoutMs = 4000) {
  const until = performance.now() + timeoutMs
  for (;;) {
    try {
      return await inspect()
    } catch (error) {
      if (
        !(error instanceof BrowserFailure) ||
        error.detail.category === "ambiguous" ||
        performance.now() >= until
      )
        throw error
      await Bun.sleep(30)
    }
  }
}

// CDP expects Windows virtual key codes even on macOS and Linux. A
// punctuation code point such as 46 (period) would dispatch Delete.
const keys = new Map<string, { code: string; windowsVirtualKeyCode: number; modifiers: number }>()
function register(code: string, windowsVirtualKeyCode: number, plain = code, shifted?: string) {
  keys.set(plain, { code, windowsVirtualKeyCode, modifiers: 0 })
  if (shifted) keys.set(shifted, { code, windowsVirtualKeyCode, modifiers: 8 })
}
for (const [code, virtualKey] of Object.entries({
  Enter: 13,
  Space: 32,
  Escape: 27,
  Backspace: 8,
  Delete: 46,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  ArrowLeft: 37,
  Home: 36,
  End: 35,
}))
  register(code, virtualKey)
register("Tab", 9, "Tab", "Shift+Tab")
for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ")
  register(`Key${letter}`, letter.charCodeAt(0), letter.toLowerCase(), letter)
for (const digit of "0123456789")
  register(`Digit${digit}`, digit.charCodeAt(0), digit, ")!@#$%^&*("[Number(digit)])
register("Semicolon", 186, ";", ":")
register("Equal", 187, "=", "+")
register("Comma", 188, ",", "<")
register("Minus", 189, "-", "_")
register("Period", 190, ".", ">")
register("Slash", 191, "/", "?")
register("Backquote", 192, "`", "~")
register("BracketLeft", 219, "[", "{")
register("Backslash", 220, "\\", "|")
register("BracketRight", 221, "]", "}")
register("Quote", 222, "'", '"')

async function pressKey(session: Session, name: string, allowClosure = false) {
  const physical = keys.get(name === " " ? "Space" : name)
  if (!physical) throw new Error("Unsupported key")
  const key = name === "Shift+Tab" ? "Tab" : name === "Space" ? " " : name
  const text = key === "Enter" ? "\r" : key.length === 1 ? key : undefined
  const definition = { ...physical, key }
  try {
    await session.send(
      "Input.dispatchKeyEvent",
      text === undefined
        ? { ...definition, type: "rawKeyDown" }
        : { ...definition, type: "keyDown", text },
    )
  } catch (error) {
    // The bubble can close before Chrome acknowledges the keyDown that closed it.
    // Space still has to be released to activate a button.
    if (
      allowClosure &&
      physical.code !== "Space" &&
      error instanceof ToolbarClosed &&
      error.dispatched
    )
      return
    throw error
  }
  try {
    await session.send("Input.dispatchKeyEvent", { ...definition, type: "keyUp" })
  } catch (error) {
    // A shortcut can close the bubble on keyDown. Space activates a native
    // button on keyUp, so its release must also have reached Chrome. Never
    // excuse an incomplete text edit. Outcomes are checked separately.
    if (
      !allowClosure ||
      !(error instanceof ToolbarClosed) ||
      (physical.code === "Space" && !error.dispatched)
    )
      throw error
  }
}

async function input(
  session: Session,
  control: Extract<Input, { kind: "press" | "type" | "fill" }>,
  node?: number,
) {
  const { keyboard } = session
  if (node !== undefined && control.locator) {
    const focused = { kind: "expectFocused", locator: control.locator, value: true } as const
    const already = keyboard && (await observeControl(session, focused, node)).status === "ok"
    if (!already) {
      await session.send("DOM.focus", { backendNodeId: node })
      const status = await observeControl(session, focused, node)
      if (status.status !== "ok") throw new BrowserFailure({ category: "mismatch" })
    }
  }
  if (keyboard) {
    await editorReady(session)
    if (control.kind === "press") return pressChord(keyboard, control.key)
    if (control.kind === "type") return keyboard.type(control.text)
  }
  if (control.kind === "press") return pressKey(session, control.key, true)
  if (control.kind === "fill") {
    const select = { code: "KeyA", key: "a", windowsVirtualKeyCode: 65, modifiers: 2 }
    await session.send("Input.dispatchKeyEvent", {
      ...select,
      type: "rawKeyDown",
      commands: ["selectAll"],
    })
    await session.send("Input.dispatchKeyEvent", { ...select, type: "keyUp" })
    if (control.text) await session.send("Input.insertText", { text: control.text })
    else await pressKey(session, "Backspace")
    return
  }
  for (const character of control.text) {
    if (/^[ -~]$/.test(character)) await pressKey(session, character)
    else await session.send("Input.insertText", { text: character })
  }
}

type Box = NonNullable<Awaited<ReturnType<typeof observeControl>>["box"]>

async function pointer(
  session: Session,
  control: Extract<Input, { kind: "pointerDown" | "pointerUp" | "hover" | "click" }>,
  node: number,
  { x, y }: Box,
) {
  const { kind } = control
  const press = () =>
    session.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    })
  const release = () =>
    session.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    })
  if (kind !== "pointerUp")
    await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })
  if (kind === "pointerDown" || kind === "click") {
    // Hover handlers can replace the element or put another control on top.
    const hovered = await observeControl(session, control, node, { point: { x, y } })
    if (hovered.status !== "ok") throw new BrowserFailure({ category: "covered" })
    if (kind === "click" && "close" in control && control.close) {
      if (!session.closing) throw new Error("This page cannot confirm that it closed")
      return clickAndClose(session.closing, press, release)
    }
    await press()
  }
  if (kind === "pointerUp" || kind === "click") {
    try {
      await release()
    } catch (error) {
      // A click can close its own bubble before Chrome acknowledges release.
      // Losing the target before dispatch is never a successful click.
      if (kind !== "click" || !(error instanceof ToolbarClosed && error.dispatched)) throw error
    }
  }
}

async function capture(session: Session, box?: Box) {
  if (box && (box.width <= 0 || box.height <= 0 || box.width > 4096 || box.height > 4096))
    throw new Error("Invalid screenshot bounds")
  const { data } = await session.send("Page.captureScreenshot", {
    format: "png",
    ...(box ? { clip: { ...box, scale: 1 }, captureBeyondViewport: true } : {}),
  })
  return Buffer.from(data, "base64")
}

type Input = Control | Exclude<TabControl, { kind: "drag" | "expectBox" | "expectUrl" }>

/** Playwright spells the platform's own command key differently. */
export function pressChord(keyboard: Keyboard, key: string) {
  return keyboard.press(key.replace(/^((?:\w+\+)*)Mod\+/, "$1ControlOrMeta+"))
}

// Focusing an editor lets it restore its own selection, commonly from a timer
// about 20 ms later. A page timer set now runs after every shorter one already
// waiting. Then require a selection that stays put for two frames.
async function editorReady(session: Session) {
  const { frameTree } = await session.send("Page.getFrameTree")
  const { executionContextId } = await session.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "lapel-editor",
  })
  const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
    contextId: executionContextId,
    awaitPromise: true,
    returnByValue: true,
    expression: `(${settleSelection})()`,
  })
  if (exceptionDetails || result.value !== true) throw new BrowserFailure({ category: "mismatch" })
}

async function settleSelection() {
  let active = document.activeElement
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
  if (!(active instanceof HTMLElement && active.isContentEditable)) return true
  // A hidden tab paints no frames.
  const frame = () =>
    new Promise<unknown>((resolve) =>
      document.hidden ? setTimeout(resolve, 20) : requestAnimationFrame(resolve),
    )
  const read = () => {
    const selection = getSelection()
    return (
      selection && [
        selection.anchorNode,
        selection.anchorOffset,
        selection.focusNode,
        selection.focusOffset,
      ]
    )
  }
  await new Promise((resolve) => setTimeout(resolve, 50))
  let before = read()
  let still = 0
  for (const until = performance.now() + 1000; performance.now() < until;) {
    await frame()
    const now = read()
    still = now?.every((value, index) => value === before?.[index]) ? still + 1 : 0
    if (still === 2) return true
    before = now
  }
  return false
}

export async function chromeControl(
  session: Session,
  control: Input,
  page?: PageScope,
): Promise<Uint8Array | undefined> {
  const host = page?.host
  if (control.kind === "preview" || control.kind === "endPreview") {
    if (!session.preview || !session.endPreview) throw new Error("Expected a toolbar")
    if (control.kind === "preview") await session.preview(control)
    else await session.endPreview()
    return
  }
  const locator = "locator" in control ? control.locator : undefined
  if (control.kind === "press" && !locator) {
    if (host) {
      await waitForControl(async () => {
        const backendNodeId = await findOverlayHost(session, host)
        const focused = await observeControl(
          session,
          { kind: "expectFocused", locator: { selector: host }, value: true },
          backendNodeId,
        )
        if (focused.status !== "ok") throw new BrowserFailure({ category: "mismatch" })
      })
    }
    await input(session, control)
    return
  }
  const found = await waitForControl(
    async () => {
      const node = locator
        ? await findControl(session, locator, page, session.search)
        : host
          ? await findOverlayHost(session, host)
          : await findControl(session, { selector: "html" }, page)
      if (control.kind === "expectAbsent") {
        if (node !== undefined) throw new BrowserFailure({ category: "mismatch" })
        return
      }
      const other =
        control.kind === "expectAbove" ? await findControl(session, control.other, page) : undefined
      if (node === undefined || (control.kind === "expectAbove" && other === undefined))
        throw new BrowserFailure({ category: "missing" })
      const { status, measurement, box } = await observeControl(session, control, node, { other })
      if (status !== "ok")
        throw new BrowserFailure({
          category: status,
          ...(measurement ? { measurement } : {}),
        })
      return { node, box }
    },
    control.kind === "expectVisible" ? control.timeoutMs : undefined,
  )
  if (!found) return
  switch (control.kind) {
    case "fill":
    case "type":
    case "press":
      await input(session, control, found.node)
      return
    case "hover":
    case "pointerDown":
    case "pointerUp":
    case "click":
      if (!found.box) throw new Error("Control position unavailable")
      await pointer(session, control, found.node, found.box)
      return
    case "screenshot":
    case "expectScreenshot":
      if ((locator || host) && !found.box) throw new Error("Screenshot bounds unavailable")
      return capture(session, locator || host ? found.box : undefined)
  }
}
