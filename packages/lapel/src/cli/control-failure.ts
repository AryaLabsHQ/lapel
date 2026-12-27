import { Schema } from "effect"
import type { Page } from "playwright"
import type { BrowserStep } from "../testing/protocol.ts"
import { chromeControl } from "./chrome-controls.ts"
import { BrowserFailure, browserFailure, Viewport } from "./failure.ts"
import type { openToolbar } from "./test-chrome.ts"
import { captureVisual, type VisualBudget } from "./visual.ts"

const parse = Schema.decodeUnknownOption(Viewport, { onExcessProperty: "error" })

// Read only the failed surface. A closed or crashed renderer cannot supply
// dimensions or images, but it must not take the original diagnostic with it.
export async function controlFailure(
  step: Extract<BrowserStep, { op: "popup.control" | "page.control" }>,
  error: unknown,
  target: Awaited<ReturnType<typeof openToolbar>> | Page,
  visuals: VisualBudget,
) {
  const detail = browserFailure(step, error)
  const read = async () => {
    const result = await target.evaluate("({ width: innerWidth, height: innerHeight })")
    const dimensions = parse(result)
    if (
      process.env.LAPEL_CAPTURE_FAILURES !== "1" ||
      !process.env.LAPEL_ARTIFACTS ||
      step.control.kind === "screenshot" ||
      step.control.kind === "expectScreenshot"
    )
      return { dimensions }
    const name = `failure-${crypto.randomUUID().replaceAll("-", "")}`
    const control = { kind: "screenshot", name } as const
    const png = await ("screenshot" in target
      ? target.screenshot({ timeout: 1500 })
      : chromeControl(target, control)
    ).catch(() => undefined)
    return { dimensions, control, png }
  }
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      read().catch(() => undefined),
      new Promise<undefined>((resolve) => {
        deadline = setTimeout(() => resolve(undefined), 2000)
      }),
    ])
    if (!result) return new BrowserFailure(detail)
    const { dimensions, control, png } = result
    const visual =
      control && png ? await captureVisual(control, png, visuals).catch(() => undefined) : undefined
    return new BrowserFailure({
      ...detail,
      ...(dimensions._tag === "Some" && { viewport: dimensions.value }),
      ...(visual && { visual }),
    })
  } finally {
    clearTimeout(deadline)
  }
}
