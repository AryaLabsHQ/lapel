// Temporary: time each phase of the toolbar popup on hosted runners.
import { keys, launchExtension } from "./runtime-chrome.ts"

const vendor = await Bun.$`cat /sys/class/dmi/id/sys_vendor`.nothrow().quiet().text()
for (const round of [1, 2]) {
  await using context = await launchExtension("packages/lapel/test/runtime-browser/dist")
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
  const origin = "https://fixture.test"
  await context.grantPermissions(["clipboard-read"], { origin })
  await context.route(`${origin}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: route.request().url().endsWith("/child")
        ? "<title>Frame</title><p>Selected words</p>"
        : `<title>Article</title><p>Parent text</p><iframe src="/child"></iframe>`,
    }),
  )
  const page = await context.newPage()
  await page.goto(`${origin}/article`)
  await worker.evaluate(() => chrome.storage.local.set({ count: { version: 1, value: 7 } }))
  const browser = context.browser()
  if (!browser) throw new Error("Chrome closed")
  const cdp = await browser.newBrowserCDPSession()
  const start = performance.now()
  const log = (what: string) =>
    console.log(
      `DIAG ${vendor.trim()} round=${round} +${Math.round(performance.now() - start)} ${what}`,
    )
  cdp.on("Target.targetCreated", ({ targetInfo }) => {
    log(`created ${targetInfo.type} ${targetInfo.url.slice(0, 60)}`)
    if (targetInfo.type === "other") void inspect(targetInfo.targetId)
  })
  cdp.on("Target.targetDestroyed", () => log("destroyed a target"))
  async function inspect(targetId: string) {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId })
    let last = ""
    cdp.on("Target.receivedMessageFromTarget", ({ message }) => {
      const value = JSON.parse(message).result?.result?.value
      if (value && value !== last) log(`popup ${(last = value)}`)
    })
    for (let id = 1; id < 400; id++) {
      await cdp
        .send("Target.sendMessageToTarget", {
          sessionId,
          message: JSON.stringify({
            id,
            method: "Runtime.evaluate",
            params: {
              expression:
                "JSON.stringify([document.readyState, document.hasFocus(), document.visibilityState, document.body?.innerText])",
            },
          }),
        })
        .catch(() => {})
      await Bun.sleep(40)
    }
  }
  await cdp.send("Target.setDiscoverTargets", { discover: true })
  await keys("alt+shift+t", "End", "Left", "Left", "Return")
  log("first keys sent")
  await Bun.sleep(300)
  await keys("Tab", "Tab", "Return")
  log("second keys sent")
  const deadline = performance.now() + 20_000
  let migrated = false
  while (!migrated && performance.now() < deadline) {
    migrated = await worker.evaluate(
      async () =>
        (await chrome.storage.local.get<{ count: { version: number } }>("count")).count.version ===
        2,
    )
    await Bun.sleep(20)
  }
  log(migrated ? "MIGRATED" : `NEVER page focus ${await page.evaluate(() => document.hasFocus())}`)
}
process.exit(0)
