import { expect, test } from "bun:test"
import { createWindow } from "domino"
import { Effect } from "effect"
import { filename } from "../src/Clip.ts"
import { convert } from "../src/Markdown.ts"

const url = "https://example.test/notes"
const capturedAt = 1_760_000_000_000
const time = new Date(capturedAt).toLocaleString()
const source = `# Notes\n\n> Source: ${url}\n\n> Clipped: ${time}\n\n---\n\n`
const fixture = (html: string) =>
  createWindow(`<title>Notes</title><body>${html}</body>`, url).document
const page = (document: Document) => Effect.runSync(convert(document, { kind: "page" }, capturedAt))
function picked(document: Document, selector: string) {
  const element = document.querySelector(selector)
  if (!element) throw new Error(`Missing fixture element: ${selector}`)
  return Effect.runSync(convert(document, { kind: "element", element }, capturedAt))
}

test("prioritizes long articles over earlier main regions and skips exactly 100 characters", () => {
  const article = "a".repeat(101)
  const main = "b".repeat(120)
  const doc = fixture(`<main>${main}</main><article>${article}</article>`)
  expect(page(doc).markdown).toBe(source + article)
  expect(
    page(fixture(`<article>  ${article.slice(1)}  </article><main>${main}</main>`)).markdown,
  ).toBe(source + main)
})

test("hidden or script-heavy articles do not outrank readable content", () => {
  const noise = "hidden".repeat(25)
  const main = "Useful content. ".repeat(10).trim()
  for (const decoy of [
    `<section hidden><article>${noise}</article></section>`,
    `<article style="display: none !important">${noise}</article>`,
    `<article><span aria-hidden="true">${noise}</span></article>`,
    `<article>Stub<script>${noise}</script><style>${noise}</style></article>`,
  ]) {
    const document = fixture(`${decoy}<main>${main}</main>`)
    const before = document.body.innerHTML
    expect(page(document).markdown).toBe(source + main)
    expect(document.body.innerHTML).toBe(before)
  }
  expect(page(fixture(`<article hidden>${noise}</article><main>Brief</main>`)).markdown).toBe(
    `${source}Brief`,
  )
})

test("the body fallback removes boilerplate and noisy tags without changing the page", () => {
  const document = fixture(`
    <header>Sign up</header><nav>Home</nav><aside>Read more</aside>
    <h2>Heading</h2><p>Use <em>this</em> <strong>link</strong> <a href=" /guide ">here</a>.</p>
    <hr><ul><li>Item</li></ul>
    <script>unsafe()</script><iframe>Embedded</iframe><noscript>Legacy</noscript>
    <style>body { color: pink }</style><div class="ad">Ad</div><footer>Contact</footer>
  `)
  const before = document.body.innerHTML
  expect(page(document)).toEqual({
    kind: "page",
    title: "Notes",
    url,
    capturedAt,
    markdown: `${source}## Heading\n\nUse _this_ **link** [here](/guide).\n\n---\n\n-   Item`,
  })
  expect(document.body.innerHTML).toBe(before)
})

test("keeps code intact including embedded fences, spaces, and link-like text", () => {
  const fence = "```"
  const code = `  **keep**  \n\n\n${fence}\n[example]( text )`
  const document = fixture(`<pre><code class="language-ts">${code}</code></pre>`)
  expect(page(document).markdown).toBe(`${source}${fence}\`ts\n${code}\n${fence}\``)
})

test("a picked pre preserves syntax tokens as code, including linked identifiers and blank lines", () => {
  const document = fixture(
    '<p>Before</p><pre><code class="highlight language-python"><span>def f():</span>\n\n    return <a href="/docs"><span>value</span></a>  \n</code></pre><p>After</p>',
  )
  expect(picked(document, "pre").markdown).toBe("```python\ndef f():\n\n    return value  \n```")
})

test("picking code omits script and style text without modifying the live block", () => {
  const document = fixture("<pre>first<script>hidden()</script>\n<style>body {}</style>last</pre>")
  const before = document.body.innerHTML
  const code = "```\nfirst\nlast\n```"
  expect(picked(document, "pre").markdown).toBe(code)
  expect(page(document).markdown).toBe(source + code)
  expect(document.body.innerHTML).toBe(before)
})

test("bare pre blocks fence both page and element copies around indented backticks", () => {
  const code = "  first\n\n   ```\n\tlast"
  const document = fixture(`<pre>${code}</pre>`)
  const fence = "````"
  const expected = `${fence}\n${code}\n${fence}`
  expect(page(document).markdown).toBe(source + expected)
  expect(picked(document, "pre").markdown).toBe(expected)
})

test("captures the selected element itself without the page header", () => {
  const document = fixture("<h3>Specific</h3><p>Other text</p>")
  expect(picked(document, "h3")).toEqual({
    markdown: "### Specific",
    title: "Element from: Notes",
    url,
    capturedAt,
    kind: "element",
  })
})

test("empty clips and lost selections fail before metadata can hide the problem", () => {
  const document = fixture("<nav>Home</nav>")
  expect(Effect.runSync(Effect.flip(convert(document, { kind: "page" }, capturedAt))).reason).toBe(
    "Empty",
  )
  expect(
    Effect.runSync(Effect.flip(convert(document, { kind: "selection", range: null }, capturedAt)))
      .reason,
  ).toBe("NoSelection")
})

test("a document without a body fails with a typed conversion error", () => {
  const document = fixture("<p>Gone</p>")
  document.body.remove()
  expect(
    Effect.runSync(Effect.flip(convert(document, { kind: "page" }, capturedAt))),
  ).toMatchObject({
    _tag: "ConversionError",
    reason: "Unreadable",
  })
})

test("download names are a single bounded filename with a safe fallback", () => {
  expect(filename(" .. ")).toBe("document.md")
  expect(filename("NUL")).toBe("_NUL.md")
  expect(filename("Selection from: How/why?")).toBe("Selection from- How-why-.md")
  expect(filename("🐈".repeat(100))).toBe(`${"🐈".repeat(60)}.md`)
})
