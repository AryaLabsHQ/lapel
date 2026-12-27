import { join } from "node:path"
import type { Page } from "playwright"
import { validId } from "../resource.ts"
import type { BrowserStep } from "../testing/protocol.ts"
import { expectAction } from "./installed-action.ts"
import { digest } from "./revision.ts"

export interface ScriptObserver extends AsyncDisposable {
  expectScript(script: string): Promise<void>
  expectAction(step: Extract<BrowserStep, { op: "page.expectAction" }>): Promise<void>
}

interface Script {
  readonly contextId: number
  readonly context: string
  readonly url: string
  readonly hash: string
  readonly length: number
  executed: boolean
}

const unavailable = () => new Error("Installed script execution unavailable")

// Attach before navigation. A page can forge both a sourceURL and a DOM marker.
// Join V8 execution counts to the actual file in the live extension world.
export async function scriptObserver(
  page: Page,
  id: string,
  root: string,
): Promise<ScriptObserver> {
  const session = await page.context().newCDPSession(page)
  const origin = `chrome-extension://${id}`
  const worlds = new Map<number, string>()
  const scripts = new Map<string, Script>()
  let main: { id: string; loaderId: string } | undefined
  function clear() {
    worlds.clear()
    scripts.clear()
  }
  session.on("Page.frameNavigated", ({ frame }) => {
    if (frame.parentId) return
    clear()
    main = { id: frame.id, loaderId: frame.loaderId }
  })
  session.on("Page.navigatedWithinDocument", ({ frameId }) => {
    if (frameId !== main?.id) return
    main = undefined
    clear()
  })
  session.on("Runtime.executionContextsCleared", clear)
  session.on("Runtime.executionContextDestroyed", ({ executionContextId }) => {
    worlds.delete(executionContextId)
  })
  session.on("Runtime.executionContextCreated", ({ context }) => {
    const data: Record<string, unknown> | undefined = context.auxData
    if (
      main &&
      context.uniqueId &&
      context.origin === origin &&
      data?.type === "isolated" &&
      data.isDefault === false &&
      data.frameId === main.id
    )
      worlds.set(context.id, context.uniqueId)
  })
  session.on("Debugger.scriptParsed", (event) => {
    const context = worlds.get(event.executionContextId)
    if (
      context &&
      !event.hasSourceURL &&
      !event.isLiveEdit &&
      event.length &&
      event.url.startsWith(`${origin}/content/`)
    )
      scripts.set(event.scriptId, {
        contextId: event.executionContextId,
        context,
        url: event.url,
        hash: event.hash,
        length: event.length,
        executed: false,
      })
  })
  try {
    await session.send("Page.enable")
    await session.send("Runtime.enable")
    await session.send("Debugger.enable")
    await session.send("Debugger.setSkipAllPauses", { skip: true })
    await session.send("Profiler.enable")
    await session.send("Profiler.startPreciseCoverage", { callCount: true, detailed: false })
  } catch {
    await session.detach()
    throw unavailable()
  }

  async function current(script: Script) {
    const {
      frameTree: { frame },
    } = await session.send("Page.getFrameTree")
    if (
      frame.id !== main?.id ||
      frame.loaderId !== main.loaderId ||
      worlds.get(script.contextId) !== script.context
    )
      throw unavailable()
    return frame.url + (frame.urlFragment ?? "")
  }

  async function recordCoverage() {
    // Taking coverage resets counters for all scripts on the page. Retain
    // positive outer-script executions together until the document changes.
    const { result } = await session.send("Profiler.takePreciseCoverage")
    for (const row of result) {
      const script = scripts.get(row.scriptId)
      const outer = row.functions[0]?.ranges[0]
      if (
        script &&
        row.url === script.url &&
        outer &&
        outer.startOffset === 0 &&
        outer.endOffset === script.length &&
        Number.isSafeInteger(outer.count) &&
        outer.count > 0
      )
        script.executed = true
    }
  }

  async function observed(name: string) {
    try {
      if (!validId(name) || !main) throw unavailable()
      const document = main
      const file = `content/${name}.js`
      const url = `${origin}/${file}`
      const hash = digest(await Bun.file(join(root, file)).bytes())
      const until = performance.now() + 4000
      do {
        if (main !== document) throw unavailable()
        const matches = Array.from(scripts.values()).filter((script) => script.url === url)
        const script = matches[0]
        if (script) {
          if (matches.length !== 1 || script.hash !== hash) throw unavailable()
          if (!script.executed) await recordCoverage()
          if (script.executed) return { script, url: await current(script) }
        }
        await Bun.sleep(30)
      } while (performance.now() < until)
    } catch {
      // File and CDP errors may contain paths, source or fixture URLs.
    }
    throw unavailable()
  }

  return {
    async expectScript(script) {
      await observed(script)
    },
    async expectAction(step) {
      const { script, url } = await observed(step.script)
      await expectAction(step, async (request) => {
        // Context numbers can be reused across process swaps. Never retarget
        // a send, even on a reload of the very same URL.
        const reply = await session.send(
          "Runtime.callFunctionOn",
          {
            uniqueContextId: script.context,
            functionDeclaration: `function (id, url, request) {
              if (window !== top || location.href !== url || chrome.runtime.id !== id) throw Error()
              return chrome.runtime.sendMessage(request)
            }`,
            arguments: [{ value: id }, { value: url }, { value: request }],
            awaitPromise: true,
            returnByValue: true,
            silent: true,
          },
          { timeout: 5000 },
        )
        if (reply.exceptionDetails || (await current(script)) !== url) throw unavailable()
        return reply.result.value
      })
    },
    async [Symbol.asyncDispose]() {
      try {
        await session.send("Profiler.stopPreciseCoverage")
      } finally {
        await session.detach()
      }
    },
  }
}
