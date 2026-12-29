import { Refused } from "../testing/protocol.ts"
import { closingMark } from "./chrome-runtime.ts"
import { type ChromeTarget, observe } from "./chrome-target.ts"

// Serialized into the page. In the task that handles the next trusted click, and
// once the page's own handlers have run, cut the page's ways to save and close it.
// The browser runs this listener last on each node, because it is added while the
// click is already on its way.
function closeAfterClick(name: string, mark: string) {
  const armed = new AbortController()
  const { signal } = armed
  const restore: (() => void)[] = []

  // A page may still save in the handlers of its own closing events.
  function isClosing() {
    const { event } = window
    return event?.isTrusted && ["pagehide", "visibilitychange", "unload"].includes(event.type)
  }

  // What a cut function returns. Awaiting it never ends, and using it as a Port or
  // an IndexedDB request does nothing.
  const nothing: unknown = new Proxy(() => undefined, {
    get: () => nothing,
    apply: () => nothing,
  })

  function cutSaving() {
    function cut(owner: unknown, methods: string[]) {
      if (typeof owner !== "object" || !owner) return
      for (const method of methods) {
        const own = Object.getOwnPropertyDescriptor(owner, method)
        const original: unknown = Reflect.get(owner, method)
        if (typeof original !== "function") continue
        const replaced = Reflect.set(owner, method, function (this: unknown, ...args: unknown[]) {
          return isClosing() ? Reflect.apply(original, this, args) : nothing
        })
        if (!replaced) throw new Error(`Could not replace ${method}`)
        restore.push(() => {
          if (own) Object.defineProperty(owner, method, own)
          else Reflect.deleteProperty(owner, method)
        })
      }
    }
    const read = (owner: unknown, key: string): unknown =>
      typeof owner === "object" && owner ? Reflect.get(owner, key) : undefined
    for (const api of new Set([read(globalThis, "chrome"), read(globalThis, "browser")])) {
      for (const area of ["local", "sync", "session"])
        cut(read(read(api, "storage"), area), ["set", "remove", "clear"])
      cut(read(api, "runtime"), ["sendMessage", "connect"])
      cut(read(api, "tabs"), ["sendMessage"])
    }
    cut(Storage.prototype, ["setItem", "removeItem", "clear"])
    cut(IDBObjectStore.prototype, ["put", "add", "delete", "clear"])
  }

  function finish() {
    armed.abort()
    cutSaving()
    // Closing aborts what the page still waits for. Errors from here on say nothing about it.
    console.debug(mark)
    // The debugger leaves a closing page. Another document can still hear it.
    new BroadcastChannel(name).postMessage("cut")
    window.close()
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
          // Nothing runs after this handler, so wait out the promises it already resolved.
          let turns = 1000
          const wait = () => (turns-- ? queueMicrotask(wait) : settle())
          wait()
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
  follow(window, "click")
  return () => {
    armed.abort()
    for (const undo of restore.splice(0)) undo()
  }
}

/**
 * Send one real click and close the page in the click's own task. The click is never repeated.
 *
 * This is a controlled close. Whatever the page does after that task cannot save, because
 * the page's own functions for it are cut first: extension storage, messages to other
 * parts of the extension, localStorage and IndexedDB. Only handlers of the page's closing
 * events still save, before their first `await`. As in any page that calls window.close(),
 * Chrome drops their chrome.storage writes and keeps their localStorage writes.
 * It does not measure how long Chrome takes to close a page.
 *
 * The cut replaces properties of the objects that own them. It misses a Port that is
 * already open, a method the page took off its object earlier, and `localStorage.x = 1`.
 * Errors after the cut do not count, including a rejection of the click's async handler.
 */
export async function clickAndClose(
  target: ChromeTarget,
  press: () => Promise<unknown>,
  release: () => Promise<unknown>,
) {
  const name = `lapel/${crypto.randomUUID()}`
  const report = await target.witness().evaluateHandle((name) => {
    const channel = new BroadcastChannel(name)
    let cut = false
    channel.onmessage = () => {
      cut = true
    }
    return { cut: () => cut, close: () => channel.close() }
  }, name)
  try {
    const { result: disarm, exceptionDetails } = await target.send("Runtime.evaluate", {
      expression: `(${closeAfterClick})(${JSON.stringify(name)}, ${JSON.stringify(closingMark)})`,
    })
    if (exceptionDetails || !disarm.objectId) throw new Error("Could not prepare the closing click")
    try {
      await press()
      // A page that is already gone never acknowledges the release. Only the page's own
      // report and its closed target count.
      release().catch(() => undefined)
      await observe(
        async () => (await report.evaluate((report) => report.cut())) && (await target.gone()),
        new Refused("The page did not close after the click."),
      )
    } catch (error) {
      if (!(await target.gone()))
        await target.send("Runtime.callFunctionOn", {
          objectId: disarm.objectId,
          functionDeclaration: "function () { this() }",
        })
      throw error
    }
  } finally {
    await report.evaluate((report) => report.close())
    await report.dispose()
  }
}
