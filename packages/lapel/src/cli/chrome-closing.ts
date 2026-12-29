import { type ChromeTarget, observe } from "./chrome-target.ts"

// Serialized into the page. Close it in the task that handles the next trusted
// click, once the page's own handlers have run. The browser runs this listener
// last on each node, because it is added while the click is already on its way.
function closeAfterClick(name: string) {
  const armed = new AbortController()
  const { signal } = armed
  let later = false

  // Any task that follows the click's own runs one of these too.
  function watchTasks() {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      later = true
    }
    port2.postMessage(0)
    setTimeout(() => {
      later = true
    })
  }

  function finish() {
    armed.abort()
    // The debugger has already left a closing page. Another document can still hear it.
    const channel = new BroadcastChannel(name)
    addEventListener("pagehide", () => channel.postMessage(later ? "later" : "same-task"))
    window.close()
    watchTasks()
    // Chrome closes the page from another process. Pause here, or tasks that
    // are already due would run in the meantime.
    // eslint-disable-next-line no-debugger -- The driver resumes a page that did not close.
    debugger
  }

  // A checkbox reports its change, and a form its submission, after the click's handlers.
  function consequence(event: Event): [EventTarget, string] | undefined {
    if (event.defaultPrevented) return
    for (const node of event.composedPath()) {
      const control = node instanceof HTMLLabelElement ? node.control : node
      if (control instanceof HTMLInputElement && ["checkbox", "radio"].includes(control.type))
        return [control, "change"]
      if (
        (control instanceof HTMLInputElement || control instanceof HTMLButtonElement) &&
        control.type === "submit" &&
        control.form
      )
        return [control.form, "submit"]
      if (control !== node) return
    }
  }

  function follow(start: EventTarget, type: string) {
    let current: Event | undefined
    start.addEventListener(
      type,
      (event) => {
        if (current || !event.isTrusted) return
        current = event
        let settled = false
        function settle() {
          if (settled) return
          settled = true
          const next = type === "click" ? consequence(event) : undefined
          if (next) follow(...next)
          else finish()
        }
        const path = event.composedPath()
        const last = path.at(-1)
        const stop = event.stopImmediatePropagation
        event.stopImmediatePropagation = () => {
          stop.call(event)
          queueMicrotask(settle)
        }
        for (const node of path)
          for (const capture of [true, false])
            node.addEventListener(
              type,
              (passing) => {
                if (passing === event && (event.cancelBubble || (node === last && !capture)))
                  settle()
              },
              { capture, signal },
            )
        if (event.cancelBubble) settle()
      },
      { capture: true, signal },
    )
  }
  // Chrome dispatches the click in the same task as the button's release.
  addEventListener("mouseup", watchTasks, { capture: true, signal })
  follow(window, "click")
  return () => armed.abort()
}

/**
 * Send one real click that also closes the page. Confirm from the page itself that no
 * later task ran. The click is never repeated.
 */
export async function clickAndClose(
  target: ChromeTarget,
  press: () => Promise<unknown>,
  release: () => Promise<unknown>,
) {
  const name = `lapel/${crypto.randomUUID()}`
  const report = await target.witness().evaluateHandle((name) => {
    const channel = new BroadcastChannel(name)
    let last: unknown
    channel.onmessage = ({ data }) => {
      last = data
    }
    return { read: () => last, close: () => channel.close() }
  }, name)
  let result: unknown
  await target.send("Debugger.enable")
  const { result: disarm, exceptionDetails } = await target.send("Runtime.evaluate", {
    expression: `(${closeAfterClick})(${JSON.stringify(name)})`,
  })
  if (exceptionDetails || !disarm.objectId) throw new Error("Could not prepare the closing click")
  try {
    await press()
    // A page that is paused or already gone never acknowledges the release.
    // Only the page's own report and its closed target count.
    release().catch(() => undefined)
    await observe(async () => {
      result ??= await report.evaluate((report) => report.read())
      return result !== undefined && (await target.gone())
    })
  } catch (error) {
    if (!(await target.gone())) {
      // Resuming fails when the page never reached the pause.
      await target.send("Debugger.resume").catch(() => undefined)
      await target.send("Runtime.callFunctionOn", {
        objectId: disarm.objectId,
        functionDeclaration: "function () { this() }",
      })
      await target.send("Debugger.disable")
    }
    throw error
  } finally {
    await report.evaluate((report) => report.close())
    await report.dispose()
  }
  if (result !== "same-task") throw new Error("The page ran another task before it closed")
}
