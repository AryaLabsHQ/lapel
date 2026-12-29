import type { StorageArea } from "../chrome/storage-area.ts"
import type { PageFault } from "../testing/fault-protocol.ts"
import { type ChromeTarget, observe } from "./chrome-target.ts"
import { ToolbarClosed } from "./test-chrome.ts"

type Limit = NonNullable<PageFault["limit"]>

/** Chrome's own words for each limit, as Chromium 161 reports them. */
export const refusals: Readonly<Record<Limit, string>> = {
  Space: "Resource::kQuotaBytes quota exceeded",
  ItemSize: "Resource::kQuotaBytesPerItem quota exceeded",
  ItemCount: "Resource::kMaxItems quota exceeded",
  WriteRate: "This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.",
}
const refused = "The write was refused."

interface Arm {
  readonly fault: number
  readonly area: StorageArea
  readonly message: string
  readonly origin: string
  readonly binding: string
}

// Serialized into the page's own world. Only this document's storage object
// changes. Frames, other pages and the worker keep Chrome's own functions.
// Chrome reports a refused callback through lastError, which no page can set, so
// those writes pass and leave the fault unconfirmed.
function refuseWrites({ fault, area, message, origin, binding }: Arm) {
  if (window.top !== window || location.origin !== origin) return
  const key = Symbol.for("lapel/page-faults")
  const existing: unknown = Reflect.get(window, key)
  const faults = existing instanceof Map ? existing : new Map<number, () => void>()
  Reflect.set(window, key, faults)
  const report: unknown = Reflect.get(window, binding)
  if (faults.has(fault) || typeof report !== "function") return
  const storage = chrome.storage[area]
  let active = true
  for (const method of ["set", "remove"] as const) {
    const original = storage[method]
    const write = (...args: unknown[]): unknown => Reflect.apply(original, storage, args)
    Reflect.set(storage, method, (...args: unknown[]) => {
      if (!active || typeof args[1] === "function") return write(...args)
      report(String(fault))
      return Promise.reject(new Error(message))
    })
  }
  faults.set(fault, () => {
    active = false
  })
}

function recover(fault: number) {
  const faults: unknown = Reflect.get(window, Symbol.for("lapel/page-faults"))
  const end: unknown = faults instanceof Map ? faults.get(fault) : undefined
  if (typeof end === "function") end()
}

/** Refuse one extension page's storage writes, also after it reloads, until recovery. */
export function pageFaults(target: ChromeTarget, id: string) {
  const binding = `lapel${crypto.randomUUID().replaceAll("-", "")}`
  const origin = `chrome-extension://${id}`
  const faults = new Map<number, { writes: number; readonly script: string }>()
  let prepared = false

  async function evaluate(expression: string) {
    const { exceptionDetails } = await target.send("Runtime.evaluate", { expression })
    if (exceptionDetails) throw new Error("Page fault failed")
  }

  return async ({ fault, action, area, limit }: PageFault) => {
    if (action === "refuse") {
      if (faults.has(fault)) throw new Error("Duplicate page fault")
      if (!prepared) {
        await target.receive(binding, (payload) => {
          const entry = faults.get(Number(payload))
          if (entry) entry.writes++
        })
        await target.send("Page.enable")
        prepared = true
      }
      const arm: Arm = {
        fault,
        area: area ?? "local",
        message: limit ? refusals[limit] : refused,
        origin,
        binding,
      }
      const source = `(${refuseWrites})(${JSON.stringify(arm)})`
      const { identifier } = await target.send("Page.addScriptToEvaluateOnNewDocument", { source })
      faults.set(fault, { writes: 0, script: identifier })
      return evaluate(source)
    }
    const entry = faults.get(fault)
    if (!entry) throw new Error("Unknown page fault")
    if (action === "expect") return observe(async () => entry.writes > 0)
    try {
      await target.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: entry.script })
      await evaluate(`(${recover})(${fault})`)
    } catch (error) {
      // A popup can close itself while its fault is active. The fault ended with it.
      if (!(error instanceof ToolbarClosed)) throw error
    }
  }
}
