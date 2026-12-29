import { Schema } from "effect"
import type { BrowserStep } from "../../testing/protocol.ts"
import type { Firefox } from "./launch.ts"

export const Point = Schema.Struct({ x: Schema.Int, y: Schema.Int })
const decodeObservation = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, matched: Schema.Boolean }),
)

export async function observe(label: string, check: () => Promise<boolean>) {
  const deadline = performance.now() + 4000
  do {
    if (await check()) return
    await Bun.sleep(30)
  } while (performance.now() < deadline)
  throw new Error(`Firefox timed out waiting for ${label}`)
}

type PageStep = Exclude<
  Extract<BrowserStep, { selector: string; op: `page.${string}` | "menu.choose" }>,
  { op: "page.expectText" }
>

// Runs only in the disposable fixture. Resolve frame selectors against the
// current document, including after navigation, and refuse ambiguous targets.
function frameWindow(selector: string) {
  const frames = document.querySelectorAll(selector)
  const [frame] = frames
  if (frames.length !== 1 || !(frame instanceof HTMLIFrameElement) || !frame.hasAttribute("srcdoc"))
    throw new Error("Expected one srcdoc frame")
  frame.scrollIntoView({ block: "nearest" })
  return frame.contentWindow
}

// Runs in the document that holds the target. A sandboxed frame has its own
// opaque origin, so its parent cannot read it.
function locate(step: PageStep, documents: WeakMap<Document, string>) {
  const framed = step.frame !== undefined
  if (framed && document.URL !== "about:srcdoc") throw new Error("Expected one srcdoc frame")
  const matches = document.querySelectorAll(step.selector)
  if (matches.length > 1) throw new Error("Ambiguous fixture selector")
  const target = matches[0]
  if (step.op === "page.expectAttached" || step.op === "page.expectAbsent") {
    const id = documents.get(document) ?? crypto.randomUUID()
    documents.set(document, id)
    return { id, matched: !!target === (step.op === "page.expectAttached") }
  }
  if (!target) throw new Error("Fixture target missing")
  target.scrollIntoView({ block: "nearest" })
  const selection = document.getSelection()
  if (step.op === "page.selectText") {
    window.focus()
    selection?.selectAllChildren(target)
    if (!selection?.toString()) throw new Error("Expected nonempty text")
    return true
  }
  let rect = target.getBoundingClientRect()
  if (step.op === "menu.choose") {
    const selected = selection && !selection.isCollapsed && selection.containsNode(target, true)
    if (step.kind === "selection") {
      const line = selected && selection.getRangeAt(0).getClientRects()[0]
      if (!line) throw new Error("Expected a visible selection")
      rect = line
    } else if (selected || (step.kind === "frame") !== framed) {
      throw new Error("Wrong menu context")
    }
  }
  const x = rect.left + rect.width / 2
  const y = rect.top + rect.height / 2
  if (!target.contains(document.elementFromPoint(x, y))) throw new Error("Fixture target obscured")
  return { x, y }
}

// Translate a point in the target's document to the screen, through its frame.
function screenPoint(x: number, y: number, selector: string | undefined) {
  const frame = selector === undefined ? undefined : document.querySelector(selector)
  const box = frame?.getBoundingClientRect()
  const left = x + (frame && box ? box.x + frame.clientLeft : 0)
  const top = y + (frame && box ? box.y + frame.clientTop : 0)
  if (frame && document.elementFromPoint(left, top) !== frame)
    throw new Error("Fixture frame obscured")
  return {
    x: Math.round(Reflect.get(window, "mozInnerScreenX") + left),
    y: Math.round(Reflect.get(window, "mozInnerScreenY") + top),
  }
}

const Frame = Schema.Struct({
  result: Schema.Struct({
    type: Schema.Literal("window"),
    value: Schema.Struct({ context: Schema.String }),
  }),
})
const Local = Schema.Struct({ x: Schema.Finite, y: Schema.Finite })

export async function openPage(firefox: Firefox, html: string) {
  const { context } = Schema.decodeUnknownSync(Schema.Struct({ context: Schema.String }))(
    await firefox.send("browsingContext.create", { type: "tab" }),
  )
  const resources = new AsyncDisposableStack()
  resources.defer(async () => {
    await firefox.send("browsingContext.close", { context })
  })
  const evaluate = (expression: string) => firefox.evaluate(context, expression)
  const isolated = (document: string, expression: string) =>
    firefox.evaluate(document, expression, "lapel-fixture")
  // WebDriver BiDi names a frame's browsing context even across origins.
  async function frameContext(selector: string) {
    const reply = await firefox.send("script.evaluate", {
      target: { context, sandbox: "lapel-fixture" },
      expression: `(${frameWindow})(${JSON.stringify(selector)})`,
      awaitPromise: false,
    })
    const frame = Schema.decodeUnknownOption(Frame)(reply)
    if (frame._tag === "None") throw new Error("Expected one srcdoc frame")
    return frame.value.result.value.context
  }
  // The isolated BiDi realm owns the document IDs. A replaced frame or a new
  // document cannot reuse a probe even when both URL and selector match.
  const probes = new Map<string, number>()
  async function target(step: PageStep) {
    const document = step.frame === undefined ? context : await frameContext(step.frame)
    const found = await isolated(
      document,
      `(${locate})(${JSON.stringify(step)}, globalThis.documents ??= new WeakMap())`,
    )
    if (step.op !== "page.click" && step.op !== "menu.choose") return found
    const { x, y } = Schema.decodeUnknownSync(Local)(found)
    return isolated(context, `(${screenPoint})(${x}, ${y}, ${JSON.stringify(step.frame)})`)
  }
  let url: string
  const focused = async () =>
    (await evaluate(`document.hasFocus() && document.visibilityState === "visible" &&
      location.href === ${JSON.stringify(url)}`)) === true
  async function navigate(body: string) {
    const path = `/${crypto.randomUUID()}`
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname !== path) return new Response(null, { status: 404 })
        return new Response(body, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy":
              "default-src 'none'; frame-src 'self'; form-action 'none'; base-uri 'none'",
          },
        })
      },
    })
    try {
      url = new URL(path, server.url).href
      await firefox.send("browsingContext.navigate", { context, url, wait: "complete" })
      await firefox.send("browsingContext.activate", { context })
      await observe("fixture focus", focused)
    } finally {
      await server.stop(true)
    }
  }
  try {
    await navigate(html)
    return {
      context,
      navigate,
      focused,
      async verify() {
        if ((await evaluate("location.href")) !== url)
          throw new Error("Firefox fixture navigated unexpectedly")
      },
      locate: target,
      async probe(step: Extract<PageStep, { op: "page.expectAttached" | "page.expectAbsent" }>) {
        let documentId: string | undefined
        await observe(step.op, async () => {
          const { id, matched } = decodeObservation(await target(step))
          if (documentId !== undefined && id !== documentId)
            throw new Error("Fixture navigated during observation")
          documentId = id
          return matched
        })
        const key = JSON.stringify([documentId, step.selector])
        const probe = probes.get(key) ?? probes.size + 1
        probes.set(key, probe)
        return probe
      },
      [Symbol.asyncDispose]: () => resources.disposeAsync(),
    }
  } catch (error) {
    await resources.disposeAsync()
    throw error
  }
}
