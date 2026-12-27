import type { CDPSession } from "playwright"
import type { Control } from "../testing/controls.ts"
import { observeControl } from "./chrome-controls-observe.ts"
import { BrowserFailure } from "./failure.ts"
import { findControl, findOverlayHost } from "./overlay-controls-scope.ts"

type Session = Pick<CDPSession, "send"> & {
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

async function key(session: Session, name: string) {
  const codes: Record<string, number> = {
    Enter: 13,
    Space: 32,
    Escape: 27,
    Tab: 9,
    Backspace: 8,
    Delete: 46,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    ArrowLeft: 37,
    Home: 36,
    End: 35,
  }
  const code = name === "Shift+Tab" ? "Tab" : name === " " ? "Space" : name
  const printable = code.length === 1
  const text = code === "Space" ? " " : code === "Enter" ? "\r" : printable ? code : undefined
  const definition = {
    code: printable
      ? /^[a-z]$/i.test(code)
        ? `Key${code.toUpperCase()}`
        : /^\d$/.test(code)
          ? `Digit${code}`
          : ""
      : code,
    key: code === "Space" ? " " : code,
    windowsVirtualKeyCode: codes[code] ?? code.toUpperCase().charCodeAt(0),
    modifiers: name === "Shift+Tab" || /^[A-Z]$/.test(code) ? 8 : 0,
  }
  await session.send(
    "Input.dispatchKeyEvent",
    text === undefined
      ? { ...definition, type: "rawKeyDown" }
      : { ...definition, type: "keyDown", text },
  )
  await session.send("Input.dispatchKeyEvent", { ...definition, type: "keyUp" })
}

async function input(
  session: Session,
  control: Extract<Control, { kind: "press" | "type" | "fill" }>,
  node?: number,
) {
  if (node !== undefined && control.locator) {
    await session.send("DOM.focus", { backendNodeId: node })
    const status = await observeControl(
      session,
      { kind: "expectFocused", locator: control.locator, value: true },
      node,
    )
    if (status.status !== "ok") throw new BrowserFailure({ category: "mismatch" })
  }
  if (control.kind === "press") return key(session, control.key)
  if (control.kind === "fill") {
    const select = { code: "KeyA", key: "a", windowsVirtualKeyCode: 65, modifiers: 2 }
    await session.send("Input.dispatchKeyEvent", {
      ...select,
      type: "rawKeyDown",
      commands: ["selectAll"],
    })
    await session.send("Input.dispatchKeyEvent", { ...select, type: "keyUp" })
    if (control.text) await session.send("Input.insertText", { text: control.text })
    else await key(session, "Backspace")
    return
  }
  for (const character of control.text) {
    if (/^[ -~]$/.test(character)) await key(session, character)
    else await session.send("Input.insertText", { text: character })
  }
}

type Box = NonNullable<Awaited<ReturnType<typeof observeControl>>["box"]>

async function pointer(
  session: Session,
  control: Extract<Control, { kind: "pointerDown" | "pointerUp" | "hover" | "click" }>,
  node: number,
  { x, y }: Box,
) {
  const { kind } = control
  if (kind !== "pointerUp")
    await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })
  if (kind === "pointerDown" || kind === "click") {
    // Hover handlers can replace the element or put another control on top.
    const hovered = await observeControl(session, control, node)
    if (hovered.status !== "ok" || hovered.box?.x !== x || hovered.box.y !== y)
      throw new BrowserFailure({ category: "covered" })
    await session.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    })
  }
  if (kind === "pointerUp" || kind === "click")
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    })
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

export async function chromeControl(
  session: Session,
  control: Control,
  host?: string,
): Promise<Uint8Array | undefined> {
  if (control.kind === "preview" || control.kind === "endPreview") {
    if (!session.preview || !session.endPreview) throw new Error("Expected a toolbar")
    if (control.kind === "preview") await session.preview(control)
    else await session.endPreview()
    return
  }
  const locator = "locator" in control ? control.locator : undefined
  if (control.kind === "press" && !locator) {
    if (host) {
      const backendNodeId = await findOverlayHost(session, host)
      const focused = await observeControl(
        session,
        { kind: "expectFocused", locator: { selector: host }, value: true },
        backendNodeId,
      )
      if (focused.status !== "ok") throw new BrowserFailure({ category: "mismatch" })
    }
    await input(session, control)
    return
  }
  const found = await waitForControl(
    async () => {
      const node = locator
        ? await findControl(session, locator, host)
        : host
          ? await findOverlayHost(session, host)
          : await findControl(session, { selector: "html" })
      if (control.kind === "expectAbsent") {
        if (node !== undefined) throw new BrowserFailure({ category: "mismatch" })
        return
      }
      const other =
        control.kind === "expectAbove" ? await findControl(session, control.other, host) : undefined
      if (node === undefined || (control.kind === "expectAbove" && other === undefined))
        throw new BrowserFailure({ category: "missing" })
      const { status, measurement, box } = await observeControl(session, control, node, other)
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
