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
    return first.exercise(second.show)
  },
  await fixture.text(),
)

assert.deepEqual(result, {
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
