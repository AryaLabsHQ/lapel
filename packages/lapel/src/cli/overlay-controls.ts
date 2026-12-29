import type { CDPSession, Page } from "playwright"
import type { PageControl, TabControl } from "../testing/controls.ts"
import { chromeControl, waitForControl } from "./chrome-controls.ts"
import { observeControl } from "./chrome-controls-observe.ts"
import { pageTarget } from "./chrome-target.ts"
import { BrowserFailure } from "./failure.ts"
import {
  findControl,
  findOverlayHost,
  type PageScope,
  waitForPaint,
} from "./overlay-controls-scope.ts"

type Size = { width: number; height: number }
type Bounds = Size & { x: number; y: number }
type Box = Extract<PageControl, { kind: "expectBox" }>
type Drag = Extract<PageControl, { kind: "drag" }>
type Capture = Extract<PageControl, { kind: "screenshot" | "expectScreenshot" }>

// Same-document history changes preserve the layout checkpoints. A new
// document, including an identical URL reloaded in the same tab, starts fresh.
const layouts = new WeakMap<Page, { loader: string; sizes: Map<string, Size> }>()

function checkpoints(page: Page, loader: string) {
  const previous = layouts.get(page)
  if (previous?.loader === loader) return previous.sizes
  const sizes = new Map<string, Size>()
  layouts.set(page, { loader, sizes })
  return sizes
}

// A disclosure can change its height before a ResizeObserver repositions
// the panel. Check bounds on both sides of the next paint.
async function nextPaint(session: CDPSession, frameId: string) {
  const { executionContextId } = await session.send("Page.createIsolatedWorld", {
    frameId,
    worldName: "lapel-layout",
  })
  const { result } = await session.send("Runtime.evaluate", {
    contextId: executionContextId,
    awaitPromise: true,
    expression: `new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 1000)
      requestAnimationFrame(() => requestAnimationFrame(() => {
        clearTimeout(timer)
        resolve(true)
      }))
    })`,
  })
  if (result.value !== true) throw new BrowserFailure({ category: "hidden" })
}

async function geometry(session: CDPSession, backendNodeId: number) {
  const { model } = await session.send("DOM.getBoxModel", { backendNodeId })
  const xs = model.border.filter((_, index) => index % 2 === 0)
  const ys = model.border.filter((_, index) => index % 2 === 1)
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  const width = Math.max(...xs) - x
  const height = Math.max(...ys) - y
  const { cssLayoutViewport } = await session.send("Page.getLayoutMetrics")
  const viewport = { width: cssLayoutViewport.clientWidth, height: cssLayoutViewport.clientHeight }
  return { box: { x, y, width, height }, viewport }
}

function expectBox(control: Box, box: Bounds, viewport: Size, saved?: Size) {
  const { x, y, width, height } = box
  const inside = x >= 0 && y >= 0 && x + width <= viewport.width && y + height <= viewport.height
  if (
    (control.x !== undefined && x !== control.x) ||
    (control.y !== undefined && y !== control.y) ||
    (control.rightInset !== undefined && viewport.width - x - width !== control.rightInset) ||
    (control.insideViewport !== undefined && inside !== control.insideViewport)
  )
    throw new BrowserFailure({ category: "mismatch" })
  function dimension(kind: keyof Size, expected?: number) {
    const actual = box[kind]
    if (expected === undefined || actual === expected) return
    const measurement = { kind, expected: Math.round(expected), actual: Math.round(actual) }
    throw new BrowserFailure({
      category: "mismatch",
      ...(Math.max(actual, expected) <= 1_000_000 && measurement.actual !== measurement.expected
        ? { measurement }
        : {}),
    })
  }
  dimension("width", control.width)
  dimension("height", control.height)
  dimension("width", saved?.width)
  dimension("height", saved?.height)
  if (control.maxWidth !== undefined && width > control.maxWidth)
    dimension("width", control.maxWidth)
}

async function drag(
  session: CDPSession,
  control: Drag,
  target: number,
  box: Bounds,
  viewport: Size,
) {
  const { fromX, fromY, toX, toY } = control
  const start = { x: Math.floor(box.x + fromX), y: Math.floor(box.y + fromY) }
  const outside = (x: number, y: number) =>
    x < 0 || x >= viewport.width || y < 0 || y >= viewport.height
  if (fromX >= box.width || fromY >= box.height || outside(start.x, start.y) || outside(toX, toY))
    throw new BrowserFailure({ category: "mismatch" })

  const hit = async () => {
    const { status } = await observeControl(
      session,
      { kind: "pointerDown", locator: control.locator },
      target,
      { point: start },
    )
    if (status !== "ok") throw new BrowserFailure({ category: status })
  }
  await hit()
  await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...start })
  // Hover itself may change what is under the pointer. Never retry input.
  await hit()
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    ...start,
    button: "left",
    buttons: 1,
    clickCount: 1,
  })
  try {
    for (let step = 1; step <= 4; step++) {
      await session.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        button: "left",
        buttons: 1,
        x: start.x + ((toX - start.x) * step) / 4,
        y: start.y + ((toY - start.y) * step) / 4,
      })
    }
  } finally {
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: toX,
      y: toY,
      button: "left",
      buttons: 0,
      clickCount: 1,
    })
  }
}

// A secondary CDP session can reset an emulated viewport to Chrome's minimum
// window width when capturing a clip. Keep capture on Playwright's own session.
async function capture(page: Page, session: CDPSession, control: Capture, host?: string) {
  await waitForControl(() => waitForPaint(session, host))
  if (!control.locator && !host) return page.screenshot()
  const clip = await waitForControl(async () => {
    const target = control.locator
      ? await findControl(session, control.locator, { host })
      : host && (await findOverlayHost(session, host))
    if (!target) throw new BrowserFailure({ category: "missing" })
    const { status, box } = await observeControl(session, control, target)
    if (status !== "ok") throw new BrowserFailure({ category: status })
    if (!box) throw new Error("Screenshot bounds unavailable")
    const { cssLayoutViewport: view } = await session.send("Page.getLayoutMetrics")
    const x = box.x - view.pageX
    const y = box.y - view.pageY
    if (x < 0 || y < 0 || x + box.width > view.clientWidth || y + box.height > view.clientHeight)
      throw new BrowserFailure({ category: "hidden" })
    return { ...box, x, y }
  })
  return page.screenshot({ clip })
}

export async function overlayControl(
  page: Page,
  control: PageControl,
  host?: string,
): Promise<Uint8Array | undefined> {
  const session = await page.context().newCDPSession(page)
  try {
    if (control.kind === "screenshot" || control.kind === "expectScreenshot")
      return await capture(page, session, control, host)
    if (control.kind !== "drag" && control.kind !== "expectBox" && control.kind !== "expectUrl") {
      return await chromeControl(session, control, { host })
    }
    await layoutControl(page, session, control, { host })
    return
  } finally {
    await session.detach()
  }
}

/** Act on a new tab, which owns its whole document, including its web components. */
export async function tabControl(page: Page, control: TabControl) {
  const session = await page.context().newCDPSession(page)
  try {
    if (control.kind === "drag" || control.kind === "expectBox" || control.kind === "expectUrl")
      return await layoutControl(page, session, control)
    await chromeControl(
      {
        send: session.send.bind(session),
        keyboard: page.keyboard,
        closing: pageTarget(page, session),
        search: { announcements: true },
      },
      control,
    )
  } finally {
    // A page that closed itself has already detached.
    if (!page.isClosed()) await session.detach()
  }
}

async function layoutControl(
  page: Page,
  session: CDPSession,
  control: Extract<PageControl, { kind: "drag" | "expectBox" | "expectUrl" }>,
  scope?: PageScope,
) {
  const resolve = async () => {
    const target = await findControl(session, control.locator, scope)
    if (!target) throw new BrowserFailure({ category: "missing" })
    const visible = await observeControl(
      session,
      { kind: "expectVisible", locator: control.locator },
      target,
    )
    if (visible.status !== "ok") throw new BrowserFailure({ category: "hidden" })
    return target
  }
  if (control.kind === "expectUrl") {
    await waitForControl(async () => {
      const backendNodeId = await resolve()
      const { nodes } = await session.send("Accessibility.getPartialAXTree", {
        backendNodeId,
        fetchRelatives: false,
      })
      const link = nodes.find(
        (node) =>
          !node.ignored && node.backendDOMNodeId === backendNodeId && node.role?.value === "link",
      )
      if (
        link?.properties?.find((property) => property.name === "url")?.value.value !== control.url
      )
        throw new BrowserFailure({ category: "mismatch" })
    })
    return
  }
  if (control.kind === "drag") {
    const target = await waitForControl(resolve)
    const { box, viewport } = await geometry(session, target)
    await drag(session, control, target, box, viewport)
    return
  }
  const { frameTree } = await session.send("Page.getFrameTree")
  const sizes = checkpoints(page, frameTree.frame.loaderId)
  const saved = control.sameSizeAs ? sizes.get(control.sameSizeAs) : undefined
  if ((control.sameSizeAs && !saved) || (control.saveSize && sizes.has(control.saveSize)))
    throw new BrowserFailure({ category: "mismatch" })
  const sample = async () => {
    const { box, viewport } = await geometry(session, await resolve())
    expectBox(control, box, viewport, saved)
    return box
  }
  const size = await waitForControl(async () => {
    const before = await sample()
    await nextPaint(session, frameTree.frame.id)
    const { x, y, width, height } = await sample()
    if (before.x !== x || before.y !== y || before.width !== width || before.height !== height)
      throw new BrowserFailure({ category: "mismatch" })
    return { width, height }
  })
  if (control.saveSize) sizes.set(control.saveSize, size)
}
