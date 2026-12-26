import assert from "node:assert/strict"
import type { CDPSession, Worker } from "playwright"
import { keys, openToolbarPopup, waitFor } from "./runtime-chrome.ts"

// Playwright doesn't list Chrome's toolbar bubble in context.pages(). Attach to its actual
// DevTools target for inspection and focus, then activate the controls with native keys.
export async function popup(
  cdp: CDPSession,
  worker: Worker,
  toolbar = false,
  expected: "hint" | "warning" = "hint",
) {
  if (toolbar) await openToolbarPopup()
  else
    await worker.evaluate(async () => {
      const { id } = await chrome.windows.getLastFocused()
      if (id === undefined) throw new Error("Missing browser window")
      await chrome.action.openPopup({ windowId: id })
    })
  const url = new URL("popup.html", worker.url()).href
  const find = async () =>
    (await cdp.send("Target.getTargets")).targetInfos.find((target) => target.url === url)
  await waitFor("toolbar popup", async () => !!(await find()))
  const target = await find()
  assert.ok(target)
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId })

  let sequence = 0
  async function inspect(expression: string): Promise<unknown> {
    const id = ++sequence
    const result = Promise.withResolvers<unknown>()
    const receive = (event: { sessionId: string; message: string }) => {
      if (event.sessionId !== sessionId) return
      const reply = JSON.parse(event.message)
      if (reply.id !== id) return
      if (reply.error || reply.result.exceptionDetails) result.reject(new Error(event.message))
      else result.resolve(reply.result.result.value)
    }
    const timer = setTimeout(() => result.reject(new Error(`Popup timeout: ${expression}`)), 5000)
    cdp.on("Target.receivedMessageFromTarget", receive)
    try {
      await cdp.send("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({
          id,
          method: "Runtime.evaluate",
          params: { expression, returnByValue: true },
        }),
      })
      return await result.promise
    } finally {
      clearTimeout(timer)
      cdp.off("Target.receivedMessageFromTarget", receive)
    }
  }

  const text = (selector: string) =>
    inspect(`document.querySelector(${JSON.stringify(selector)})?.textContent`)
  const status = async (kind: "hint" | "success" | "error" | "warning") => {
    const role = kind === "error" || kind === "warning" ? "alert" : "status"
    const selector = `[role=${role}][data-kind="${kind}"]`
    await waitFor(`popup status ${kind}`, async () => !!(await text(selector)))
    return text(selector)
  }
  await status(expected)
  return {
    text,
    async expectFocus(selector: string) {
      await waitFor(
        `focus on ${selector}`,
        async () =>
          (await inspect(`document.activeElement.matches(${JSON.stringify(selector)})`)) === true,
      )
    },
    status,
    async countClipboardWrites() {
      // Forward every call to the actual clipboard. A failed save must not repeat the copy.
      await inspect(`{
        const clipboard = navigator.clipboard
        const write = clipboard.writeText.bind(clipboard)
        let writes = 0
        clipboard.writeText = (text) => { writes++; return write(text) }
        window.countWrites = () => writes
      }; void 0`)
      return () => inspect("window.countWrites()")
    },
    async activate(name: "pick" | "convert" | "recopy" | "download" | "shortcuts") {
      const selector = JSON.stringify(`#${name} button:enabled:not([aria-disabled="true"])`)
      assert.equal(
        await inspect(
          `document.querySelector(${selector})?.focus(); document.activeElement.matches(${selector})`,
        ),
        true,
      )
      await keys("Return")
    },
    async expectPagehideCleanup() {
      // Keep the target alive for inspection after dispatching the lifecycle event.
      await inspect('window.dispatchEvent(new PageTransitionEvent("pagehide"))')
      await waitFor(
        "popup disposal",
        async () => (await inspect('document.getElementById("root").childNodes.length')) === 0,
      )
    },
    async close() {
      await keys("Escape")
      await waitFor("popup close", async () => !(await find()))
    },
  }
}
