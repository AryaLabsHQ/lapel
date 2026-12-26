import assert from "node:assert/strict"
import { chromium } from "playwright"

const { outputs } = await Bun.build({
  entrypoints: [`${import.meta.dir}/fixture.ts`],
  target: "browser",
})
const [fixture] = outputs
assert(fixture)
await using browser = await chromium.launch({ channel: "chromium" })
const page = await browser.newPage()
const result = await page.evaluate(
  async (source) => {
    const load = (): Promise<typeof import("./fixture.ts")> =>
      import(URL.createObjectURL(new Blob([source], { type: "text/javascript" })))
    const first = await load()
    const second = await load()
    return Promise.race([
      first.exercise(second.show),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("Content UI exercise hung")), 5000)
      }),
    ])
  },
  await fixture.text(),
)

assert.deepEqual(result, {
  sessions: {
    pending: true,
    mounted: true,
    preserved: true,
    completed: true,
    failed: "unavailable",
    defect: "Error: ContentUI/Forgot completed before ready()",
    attempts: 1,
    diagnostic: "ContentUI/Notice failed after ready()",
    remaining: 0,
  },
  cancellation: { replaced: true, waiting: true, aborted: true },
  notice: { events: ["old notice released", "cycle rejected", "new notice mounted"], hosts: 1 },
  reentry: {
    errors: [
      ...Array(3).fill("Error: ContentUI/Self cannot replace ContentUI/Self in a cycle"),
      "Error: ContentUI/Nested cannot replace ContentUI/Self in a cycle",
    ],
    hosts: 1,
  },
  isolated: true,
  replaced: ["first"],
  afterDismiss: ["first", "second"],
  afterPagehide: ["first", "second", "other"],
  concurrent: 2,
  events: ["second"],
  cancelledTimers: ["first", "second", "other"],
  interrupted: true,
  queued: { opened: false, cancelled: true },
  failed: true,
  remaining: 0,
})
console.log(`Chromium ${browser.version()} content UI lifecycle passed`)
