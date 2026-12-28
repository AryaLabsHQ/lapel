import { expect, test } from "bun:test"
import { build } from "./build.ts"
import { guides, render, validate } from "./guides.ts"
import { catalog } from "./reference.ts"

test("every guide, CLI option and API example is available without client-side rendering", () => {
  const files = build()
  const full = files.get("/llms-full.txt")
  for (const { path, markdown } of guides()) {
    const name = `${path.slice(0, -1)}.md`
    expect(files.get("/llms.txt")).toContain(`(${name})`)
    expect(files.get(name)).toBe(markdown)
    expect(files.get(`${path}index.html`)).toContain("<article>")
  }
  expect(files.get("/docs/porting/index.html")).toContain('href="/docs/runtime/"')
  expect(files.get("/docs/porting/index.html")).toContain("examples/markdown-it/extension.ts")
  const api = catalog()
  expect(files.get("/api.json")).toEqual(JSON.stringify(api, null, 2))
  for (const symbol of api.symbols) {
    expect(full).toContain(symbol.signature)
    expect(full).toContain(symbol.example.trim())
  }
  expect(files.get("/cli.md")).toContain("lapel verify")
  expect(files.get("/cli.md")).toContain("--offline")
  expect(files.get("/index.html")).toContain("tempo-popup.png")
  expect(files.get("/index.html")).toContain("bun lapel zip")
}, 30_000)

test("render preserves code, escapes raw HTML and resolves links from a nested guide", () => {
  const { body } = render({
    title: "Example",
    path: "/docs/nested/example/",
    section: "Test",
    markdown: [
      "[agent](../agent.md#inspect-chrome-entries)",
      "[source](../../package.json)",
      "<script>console.log(1)</script>",
      "`[unchanged](../agent.md)`",
    ].join("\n\n"),
  })
  expect(body).toContain('href="/docs/agent/#inspect-chrome-entries"')
  expect(body).toContain('class="source">package.json')
  expect(body).not.toContain("<script>")
  expect(body).toContain("<code>[unchanged](../agent.md)</code>")
})

test("reject dangling routes and anchors, duplicate IDs, and remote runtime assets", () => {
  for (const bad of [
    '<a href="/missing/">missing</a>',
    '<a href="#missing">missing</a>',
    '<p id="twice"></p><p id="twice"></p>',
    '<img src="https://example.test/tracker">',
    '<a href="javascript:alert(1)">bad</a>',
  ]) {
    expect(() => validate(new Map([["/index.html", bad]]))).toThrow()
  }
})
