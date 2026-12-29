import type { BrowserContext, CDPSession, Page } from "playwright"

/** One extension document's debugger. A toolbar bubble and a tab both provide it. */
export interface ChromeTarget {
  readonly send: CDPSession["send"]
  /** Give the page a function that reports one string. It also survives a reload. */
  receive(name: string, report: (payload: string) => void): Promise<void>
  gone(): Promise<boolean>
  /** Another document of the same extension, which outlives this one. */
  witness(): Page
}

/** The driver's own background document. The extension runs no script there. */
export function witnessPage(context: BrowserContext, origin: string) {
  const page = context.pages().find((page) => page.url() === `${origin}/manifest.json`)
  if (!page) throw new Error("No extension document to report to")
  return page
}

export function pageTarget(page: Page, session: CDPSession): ChromeTarget {
  return {
    send: session.send.bind(session),
    async receive(name, report) {
      session.on("Runtime.bindingCalled", (event) => {
        if (event.name === name) report(event.payload)
      })
      // Without this a new document in the same tab gets no function.
      await session.send("Runtime.enable")
      await session.send("Runtime.addBinding", { name })
    },
    gone: async () => page.isClosed(),
    witness: () => witnessPage(page.context(), page.url().split("/", 3).join("/")),
  }
}

export async function observe(
  predicate: () => Promise<boolean>,
  late = new Error("Browser expectation timed out"),
) {
  const deadline = performance.now() + 4000
  do {
    if (await predicate()) return
    await Bun.sleep(30)
  } while (performance.now() < deadline)
  throw late
}
