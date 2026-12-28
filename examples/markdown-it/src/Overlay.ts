import * as Browser from "@lapeljs/core/browser"
import { Effect, Schema } from "effect"

function label(root: ShadowRoot, kind: "picker" | "notice", urgent = false) {
  root.host.setAttribute("data-markdown-it", kind)
  const status = root.ownerDocument.createElement("div")
  const dark = root.ownerDocument.defaultView?.matchMedia("(prefers-color-scheme: dark)").matches
  status.setAttribute("role", urgent ? "alert" : "status")
  status.style.cssText = `
    all: initial; color-scheme: light dark; pointer-events: none;
    position: fixed; inset: auto 16px 16px auto; z-index: 2147483647;
    max-width: min(420px, 80vw); box-sizing: border-box;
    padding: 10px 14px; border-radius: 8px; box-shadow: 0 2px 18px #0003;
    background: ${dark ? "#171b19" : "#fafaf6"}; color: ${dark ? "#f1f5ef" : "#1a241f"};
    border-inline-start: 4px solid ${dark ? "#64e6aa" : "#10744f"};
    font: 500 14px/1.5 system-ui; overflow-wrap: anywhere;
  `
  if (urgent) status.style.borderInlineStartColor = dark ? "#ffab96" : "#a43718"
  root.append(status)
  return status
}

export const Notice = Browser.ContentUI("Notice", {
  payload: Schema.Struct({ text: Schema.String, urgent: Schema.Boolean }),
  uses: { doc: Browser.document },
  run: ({ doc }, session, { text, urgent }) =>
    Effect.gen(function* () {
      const status = label(session.root, "notice", urgent)
      status.textContent = text
      if (urgent) {
        const options = { signal: session.signal, capture: true }
        const dismiss = (event: Event) => {
          if (event.isTrusted) session.dismiss()
        }
        doc.addEventListener("keydown", dismiss, options)
        doc.addEventListener("pointerdown", dismiss, options)
      }
      session.ready()
      if (urgent) return yield* Effect.never
      yield* Effect.sleep("2 seconds")
    }),
})

function eligible(target: EventTarget | null): target is Element {
  if (!(target instanceof Element) || !target.isConnected) return false
  if (
    target.matches(
      "html,body,head,script,style,noscript,iframe,object,embed,br,hr,wbr,meta,link,base,source,track",
    )
  )
    return false
  if (target.matches("div,span") && !target.attributes.length && !target.textContent?.trim())
    return false
  const rect = target.getBoundingClientRect()
  return rect.width >= 10 && rect.height >= 10 && target.checkVisibility()
}

function pickTarget(target: EventTarget | null) {
  if (!(target instanceof Element)) return null
  // A syntax token belongs to its code block, even if the highlighter adds links.
  const candidate = target.closest("pre") ?? target.closest("a[href]") ?? target
  return eligible(candidate) ? candidate : null
}

const instructions = "Click to copy, or use ↑ ↓ and Enter. Esc cancels."

export function pick({ root, signal, ready }: Browser.ContentUISession, document: Document) {
  return Effect.callback<Element | null>((resume) => {
    const window = document.defaultView
    if (!window) {
      resume(Effect.die(new Error("No live document")))
      return
    }
    const status = label(root, "picker")
    status.textContent = instructions
    const highlight = document.createElement("div")
    highlight.style.cssText = `
      position: fixed; z-index: 2147483646; pointer-events: none; box-sizing: border-box;
      outline: 2px solid #10744f; box-shadow: inset 0 0 0 2px #fafaf6; background: #10744f20;
    `
    highlight.hidden = true
    root.append(highlight)
    let current: Element | null = null

    function position() {
      if (!current || pickTarget(current) !== current) {
        highlight.hidden = true
        return
      }
      highlight.hidden = false
      const { top, left, width, height } = current.getBoundingClientRect()
      Object.assign(highlight.style, {
        top: `${top}px`,
        left: `${left}px`,
        width: `${width}px`,
        height: `${height}px`,
      })
    }

    function show(element: Element | null, keyboard = false) {
      if (element === current) return
      current = element
      if (keyboard) element?.scrollIntoView({ block: "nearest", inline: "nearest" })
      status.textContent =
        keyboard && element
          ? `${element.localName} · ${element.textContent?.trim().slice(0, 60)}. ${instructions}`
          : instructions
      position()
    }

    // Stop intercepting the page before starting the clipboard effect.
    const events = new AbortController()
    signal.addEventListener("abort", () => events.abort(), { once: true })
    const options = { signal: events.signal, capture: true }
    function finish(element: Element | null) {
      events.abort()
      root.replaceChildren()
      resume(Effect.succeed(element))
    }

    document.addEventListener(
      "pointermove",
      (event) => {
        if (event.isTrusted) show(pickTarget(event.target))
      },
      options,
    )
    function onClick(event: MouseEvent) {
      if (!event.isTrusted || !(event.target instanceof Element)) return
      const target = pickTarget(event.target)
      // Even a link too small to pick would otherwise navigate or open a tab.
      if ((!target || event.button !== 0) && !event.target.closest("a[href]")) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (target && event.button === 0) finish(target)
    }
    document.addEventListener("click", onClick, options)
    document.addEventListener("auxclick", onClick, options)
    document.addEventListener(
      "keydown",
      (event) => {
        if (!event.isTrusted || event.altKey || event.metaKey || event.ctrlKey || event.isComposing)
          return
        if (!["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(event.key)) return
        event.preventDefault()
        event.stopImmediatePropagation()
        if (event.key === "Escape") return finish(null)
        if (event.key === "Enter") {
          if (current && pickTarget(current) === current) finish(current)
          return
        }
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
          acceptNode: (node) =>
            pickTarget(node) === node ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
        })
        const forward = event.key === "ArrowDown"
        if (current && document.body.contains(current)) walker.currentNode = current
        const next = forward ? walker.nextNode() : walker.previousNode()
        if (next instanceof Element) show(next, true)
      },
      options,
    )
    window.addEventListener("scroll", position, options)
    window.addEventListener("resize", position, options)
    ready()
  })
}
