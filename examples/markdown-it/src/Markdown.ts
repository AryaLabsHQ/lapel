import { Effect } from "effect"
import Turndown from "turndown"
import { type Clip, ConversionError } from "./Clip.ts"

const candidates = [
  "article",
  "main",
  '[role="main"]',
  ".post-content",
  ".article-content",
  ".entry-content",
  "#content",
]
const boilerplate = [
  "header",
  "nav",
  "footer",
  "aside",
  ".sidebar",
  ".navigation",
  ".menu",
  ".ad",
  ".advertisement",
  '[role="navigation"]',
  '[role="banner"]',
  '[role="complementary"]',
].join(",")

function mainContent(document: Document, scratch: Document) {
  // Prune the detached copy before scoring. Script text and hidden templates
  // can otherwise outrank the visible article, or leak into the body fallback.
  const copy = scratch.importNode(document.body, true)
  for (const node of copy.querySelectorAll(
    'script,style,noscript,iframe,[hidden],[aria-hidden="true"]',
  )) {
    node.remove()
  }
  for (const node of copy.querySelectorAll<HTMLElement>("[style]")) {
    const { display, visibility, contentVisibility } = node.style
    if (display === "none" || visibility === "hidden" || contentVisibility === "hidden")
      node.remove()
  }
  for (const selector of candidates) {
    for (const candidate of Array.from(copy.querySelectorAll<HTMLElement>(selector))) {
      if ((candidate.textContent?.trim().length ?? 0) > 100) return candidate
    }
  }
  for (const node of copy.querySelectorAll(boilerplate)) node.remove()
  return copy
}

// A range omits its common ancestor. Restore only the formatting shells,
// never adjacent text from the page or a surrounding block.
const inline = new Set(["A", "B", "STRONG", "I", "EM", "CODE", "SPAN", "MARK", "SMALL", "U"])
function selection(scratch: Document, range: Range) {
  const common = range.commonAncestorContainer
  let ancestor: Node | null = common.nodeType === common.TEXT_NODE ? common.parentElement : common
  const selected = scratch.importNode(range.cloneContents(), true)
  while (ancestor && inline.has(ancestor.nodeName)) {
    const shell = scratch.importNode(ancestor, false)
    shell.appendChild(selected)
    selected.appendChild(shell)
    ancestor = ancestor.parentElement
  }
  return selected
}

type Source =
  | { kind: "page" }
  | { kind: "selection"; range: Range | null }
  | { kind: "element"; element: Element }

function fragment(document: Document, source: Source) {
  const scratch = document.implementation.createHTMLDocument()
  switch (source.kind) {
    case "page":
      return mainContent(document, scratch)
    case "selection":
      return source.range && !source.range.collapsed ? selection(scratch, source.range) : null
    case "element": {
      // Turndown converts children. Include the selected element's own heading, link, etc.
      const wrapper = scratch.createDocumentFragment()
      wrapper.appendChild(scratch.importNode(source.element, true))
      return wrapper
    }
  }
}

export const convert = (document: Document, source: Source, capturedAt: number) =>
  Effect.gen(function* () {
    const body = yield* Effect.try({
      try: () => {
        const node = fragment(document, source)
        if (!node) return null
        // Clean links before conversion. A global whitespace pass would also rewrite code.
        for (const anchor of node.querySelectorAll("a[href]")) {
          anchor.setAttribute("href", anchor.getAttribute("href")?.trim() ?? "")
        }
        const converter = new Turndown({
          headingStyle: "atx",
          bulletListMarker: "-",
          hr: "---",
          codeBlockStyle: "fenced",
        })
        converter.remove(["script", "style", "noscript", "iframe"])
        return converter.turndown(node).trim()
      },
      catch: () => new ConversionError({ reason: "Unreadable" }),
    })
    if (body === null) return yield* new ConversionError({ reason: "NoSelection" })
    if (!body) return yield* new ConversionError({ reason: "Empty" })

    const { title, URL: url } = document
    const { kind } = source
    if (kind === "page") {
      const heading = title ? `# ${title}\n\n` : ""
      const time = new Date(capturedAt).toLocaleString()
      const markdown = `${heading}> Source: ${url}\n\n> Clipped: ${time}\n\n---\n\n${body}`
      return { kind, markdown, title, url, capturedAt } satisfies Clip
    }
    const label = kind === "selection" ? "Selection" : "Element"
    return {
      kind,
      markdown: body,
      title: `${label} from: ${title}`,
      url,
      capturedAt,
    } satisfies Clip
  })
