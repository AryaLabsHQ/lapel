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

type PageStep = Extract<BrowserStep, { selector: string; op: `page.${string}` | "menu.choose" }>

// Runs only in the disposable fixture. Resolve frame selectors against the
// current document, including after navigation, and refuse ambiguous targets.
function locate(step: PageStep, documents: WeakMap<Document, string>) {
  const frame = step.frame === undefined ? undefined : document.querySelectorAll(step.frame)
  const child = frame?.[0]
  if (
    frame &&
    (frame.length !== 1 ||
      !(child instanceof HTMLIFrameElement) ||
      child.contentDocument?.URL !== "about:srcdoc")
  )
    throw new Error("Expected one srcdoc frame")
  const doc = child instanceof HTMLIFrameElement ? child.contentDocument : document
  if (!doc) throw new Error("Frame unavailable")
  const matches = doc.querySelectorAll(step.selector)
  if (matches.length > 1) throw new Error("Ambiguous fixture selector")
  const target = matches[0]
  if (step.op === "page.expectAttached" || step.op === "page.expectAbsent") {
    const id = documents.get(doc) ?? crypto.randomUUID()
    documents.set(doc, id)
    return { id, matched: !!target === (step.op === "page.expectAttached") }
  }
  if (!target) throw new Error("Fixture target missing")
  child?.scrollIntoView({ block: "nearest" })
  target.scrollIntoView({ block: "nearest" })
  const selection = doc.getSelection()
  if (step.op === "page.selectText") {
    doc.defaultView?.focus()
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
    } else if (selected || (step.kind === "frame") !== !!child) {
      throw new Error("Wrong menu context")
    }
  }
  const x = rect.left + rect.width / 2
  const y = rect.top + rect.height / 2
  if (!target.contains(doc.elementFromPoint(x, y))) throw new Error("Fixture target obscured")
  const left = x + (child ? child.getBoundingClientRect().x + child.clientLeft : 0)
  const top = y + (child ? child.getBoundingClientRect().y + child.clientTop : 0)
  if (child && document.elementFromPoint(left, top) !== child)
    throw new Error("Fixture frame obscured")
  return {
    x: Math.round(Reflect.get(window, "mozInnerScreenX") + left),
    y: Math.round(Reflect.get(window, "mozInnerScreenY") + top),
  }
}

export async function openPage(firefox: Firefox, html: string) {
  const { context } = Schema.decodeUnknownSync(Schema.Struct({ context: Schema.String }))(
    await firefox.send("browsingContext.create", { type: "tab" }),
  )
  const resources = new AsyncDisposableStack()
  resources.defer(async () => {
    await firefox.send("browsingContext.close", { context })
  })
  const evaluate = (expression: string) => firefox.evaluate(context, expression)
  // The isolated BiDi realm owns the document IDs. A replaced frame or a new
  // document cannot reuse a probe even when both URL and selector match.
  const probes = new Map<string, number>()
  const target = (step: PageStep) =>
    firefox.evaluate(
      context,
      `(${locate})(${JSON.stringify(step)}, globalThis.documents ??= new WeakMap())`,
      "lapel-fixture",
    )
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
      async requireFocus() {
        if (!(await focused())) throw new Error("Firefox fixture is not in the foreground")
      },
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
