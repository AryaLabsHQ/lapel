import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium, type Locator, type Page } from "playwright"

export async function waitFor(description: string, check: () => Promise<boolean>) {
  const deadline = Date.now() + 5000
  while (!(await check())) {
    if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${description}`)
    await Bun.sleep(50)
  }
}

export async function launchExtension(directory: string) {
  assert.equal(process.env.LAPEL_XVFB, "1", "Run inside a fresh Xvfb display")
  const dir = resolve(directory)
  const context = await chromium.launchPersistentContext("", {
    headless: false,
    args: ["--lang=en-US", `--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  })
  context.setDefaultTimeout(5000)
  return context
}

export async function keys(...sequence: string[]) {
  assert.equal(process.env.LAPEL_XVFB, "1", "Native input requires an isolated Xvfb display")
  await Bun.$`xdotool key --delay 45 ${sequence}`
}

// In a clean profile Chrome's Extensions menu contains only the test extension.
export async function openToolbarPopup() {
  await keys("alt+shift+t", "End", "Left", "Left", "Return")
  await Bun.sleep(300)
  await keys("Tab", "Tab", "Return")
}

export async function chooseMenu(target: Locator, kind: "page" | "selection") {
  if (kind === "selection") await target.selectText()
  await target.click({ button: "right", position: { x: 10, y: 8 } })
  // Wait for the native menu. Chromium puts Inspect and (for pages) View source last.
  await Bun.sleep(150)
  if (kind === "selection") await keys("End", "Up", "Return")
  else await keys("End", "Up", "Up", "Return")
}

export async function expectClipboard(page: Page, expected: string) {
  // Resolve each browser read before comparing. A pending Promise is itself truthy.
  let actual: string | undefined
  await waitFor("clipboard text", async () => {
    actual = await page.evaluate(() => navigator.clipboard.readText())
    return actual === expected
  })
  assert.equal(actual, expected)
}
