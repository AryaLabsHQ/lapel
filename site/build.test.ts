import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build, write } from "./build.ts"
import { descriptions } from "./descriptions.ts"
import { resolveLinks, validate } from "./guides.ts"
import { repository } from "./identity.ts"
import { catalog, type Page, root } from "./reference.ts"
import { verify, verifyHead } from "./verify.ts"

const { pages: published, files } = build()

function page(name: string) {
  const [, frontmatter, body] =
    /^---\n([\s\S]+?)\n---\n\n([\s\S]+)$/.exec(files.get(`content/${name}.md`) ?? "") ?? []
  if (!frontmatter || !body) throw new Error(`Missing page ${name}`)
  const fields = Bun.YAML.parse(frontmatter) as {
    title: string
    description: string
    slug?: string
  }
  return { ...fields, body }
}

const list = (name: string): string[] =>
  JSON.parse((files.get(`content/${name}/meta.ts`) ?? "").replace("export default ", "")).pages

test("every guide keeps its URL and appears once in the sidebar", () => {
  const guides = [...new Bun.Glob("**/*.md").scanSync({ cwd: `${root}/docs` })]
  const chapters = list("docs").slice(1)
  const pages = chapters.flatMap((key) => list(`docs/(${key})`).map((name) => ({ key, name })))
  expect(pages.map(({ name }) => `${name}.md`).sort()).toEqual([...guides, "porting.md"].sort())
  for (const { key, name } of pages) {
    // Blume derives /docs/<name> from the file, so an explicit route would mean it moved.
    expect(page(`docs/(${key})/${name}`)).toMatchObject({
      title: expect.any(String),
      description: expect.any(String),
    })
    expect(page(`docs/(${key})/${name}`)).not.toHaveProperty("slug")
  }
  expect(page("docs/index").title).toBe("Build your first extension")
  const porting = page("docs/(get-started)/porting").body
  expect(porting).toContain("](/docs/runtime)")
  expect(porting).toContain("`examples/markdown-it/extension.ts`")
  expect(porting).not.toMatch(/^# /m)
})

test("written descriptions belong to published pages and reach their frontmatter", () => {
  const routes = new Map(published.map(({ path, file }) => [path, file.slice(0, -".md".length)]))
  for (const [path, description] of Object.entries(descriptions)) {
    expect(page(routes.get(path) ?? path).description).toBe(description)
  }
})

test("the API reference publishes every symbol in the catalog", () => {
  const api = catalog()
  expect(files.get("public/api.json")).toBe(JSON.stringify(api, null, 2))
  const pages = list("api").map((name) => ({ slug: `api/${name}`, ...page(`api/${name}`) }))
  expect(pages.slice(1).map(({ slug }) => slug)).toEqual(
    [...new Set(api.symbols.map(({ module }) => module))].map((module) =>
      module.replace("@lapeljs", "api"),
    ),
  )
  for (const symbol of api.symbols) {
    const module = pages.find(({ title }) => title === symbol.module)
    expect(module?.body).toContain(`## ${symbol.symbol}\n`)
    expect(module?.body).toContain(symbol.signature.trim())
    expect(module?.body).toContain(symbol.example.trim())
  }
})

test("CLI flags and API literals stay in code, away from smart punctuation", () => {
  const cli = page("cli/index").body
  expect(cli).toContain("bun lapel verify")
  expect(cli).toContain("- `--offline`")
  expect(cli).toContain("`dist-<target>`")
  for (const { body } of [page("cli/index"), ...list("api").map((name) => page(`api/${name}`))]) {
    const blank = () => ""
    const text = Bun.markdown.render(body, { code: blank, codespan: blank })
    expect(text).not.toMatch(/--|"|\.\.\./)
  }
})

test("links resolve from the source file and code stays untouched", () => {
  const routes = new Map([["docs/agent.md", "/docs/agent"]])
  const resolve = (markdown: string) => resolveLinks(markdown, "docs/nested/example.md", routes)
  expect(resolve("[agent](../agent.md#read-the-change-report)")).toBe(
    "[agent](/docs/agent#read-the-change-report)",
  )
  expect(resolve("[`explain`](/docs/explain/#x) [home](/)")).toBe(
    "[`explain`](/docs/explain#x) [home](/)",
  )
  expect(resolve("[source](../../package.json)")).toBe("source `package.json`")
  for (const same of [
    "[external](https://example.test/a/) [here](#anchor)",
    "`[code](../agent.md)` ``[a`b](../agent.md)``",
    "```md\n[code](../agent.md)\n```",
    "1. Step\n\n   ~~~md\n   [code](../missing.md)\n   ~~~",
  ]) {
    expect(resolve(same)).toBe(same)
  }
  expect(() => resolve("[missing](../missing.md)")).toThrow("missing source")
  expect(() => resolve("[outside](../../../secret.md)")).toThrow("missing source")
})

test("reject dangling routes and anchors, unresolved links, raw HTML and duplicate pages", () => {
  const check = (markdown: string) => validate([{ path: "/docs", markdown }], ["/api.json"])
  check("## Same\n\n## Same\n\n[one](#same-1) [two](/docs#same) [data](/api.json) [home](/)")
  for (const bad of [
    "[missing](/missing)",
    "[missing](#missing)",
    "[relative](agent.md)",
    "[reference][agent]\n\n[agent]: agent.md",
    "[script](javascript:alert)",
    "![tracker](https://example.test/tracker)",
    "<script>console.log(1)</script>",
  ]) {
    expect(() => check(bad)).toThrow()
  }
  const twice = { path: "/docs", markdown: "Text" }
  expect(() => validate([twice, twice], [])).toThrow("Duplicate page")
})

test("cleanup removes only files recorded by an earlier generation", async () => {
  const site = mkdtempSync(join(tmpdir(), "lapel-site-"))
  try {
    const at = (name: string) => join(site, name)
    await Bun.write(at("content/docs/mine.md"), "# Mine")
    const old = new Map([
      ["content/docs/old.md", "old"],
      ["content/docs/kept.md", "old"],
      ["public/api.json", "{}"],
    ])
    await write(old, site)
    await write(new Map([["content/docs/kept.md", "new"]]), site)
    expect(existsSync(at("content/docs/old.md"))).toBe(false)
    expect(await Bun.file(at("content/docs/kept.md")).text()).toBe("new")
    expect(await Bun.file(at("content/docs/mine.md")).text()).toBe("# Mine")
    expect(existsSync(at("public/api.json"))).toBe(true)

    await Bun.write(at("overview.md"), "Keep")
    for (const unsafe of ["content/../overview.md", "overview.md", "/etc/hosts.md", 1]) {
      await Bun.write(at("content/.generated.json"), JSON.stringify([unsafe]))
      await expect(write(new Map(), site)).rejects.toThrow("Unexpected entries")
    }
    expect(await Bun.file(at("overview.md")).text()).toBe("Keep")
  } finally {
    rmSync(site, { recursive: true })
  }
})

test("PageGraph checks the homepage and generated pages before deployment", () => {
  const url = "https://lapel.test/"
  const head = `<title>Lapel</title><meta name="description" content="Build browser extensions.">
    <link rel="canonical" href="${url}">`
  const product = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication","name":"Lapel"}</script>`
  expect(verifyHead(url, head + product)).toEqual([])
  expect(verifyHead(url, head)).toContain(`${url}: Missing valid SoftwareApplication data`)
  const docs = `${url}docs`
  expect(verifyHead(docs, head.replace(url, docs))).toEqual([])
  expect(verifyHead(docs, `${head}<meta name="robots" content="noindex, follow">`)).toEqual([
    `${docs}: Expected canonical URL ${docs}`,
    `${docs}: Page blocks indexing`,
  ])
})

test("the verifier reports each kind of damage to a finished site", () => {
  const site = "https://lapel.test"
  const page: Page = {
    path: "/docs",
    file: "docs/index.md",
    title: "Docs",
    markdown: "## Start",
  }
  const generated = {
    pages: [page],
    files: new Map([
      ["content/docs/index.md", "## Start"],
      ["public/api.json", "{}"],
    ]),
  }
  const github = `<a href="${repository}" aria-label="Open Lapel on GitHub"></a>`
  const html = `${github}<h2 id="start"><a href="#start">Start</a></h2><img src="/a.webp" srcset="/a.webp 1x, /a.webp 2x">
    <a href="/docs/#start">Here</a><a href="https://example.test/">Out</a><meta content="${site}/a.webp">`
  const dist = new Map([
    ["/docs/index.html", html],
    ["/docs.md", "## Start"],
    ["/a.webp", ""],
    ["/index.html", `${github}<a href="/docs">Docs</a>`],
    ["/index.md", "[Docs](/docs#start)"],
    ["/404.html", ""],
    ["/api.json", "{}"],
    ["/llms.txt", `[Docs](${site}/docs)`],
    ["/llms-full.txt", ""],
    ["/robots.txt", `Sitemap: ${site}/sitemap.xml`],
    ["/sitemap.xml", `<loc>${site}/docs</loc>`],
    ["/style.css", `a{b:url(/a.webp);c:url("data:image/svg+xml,filter='url(%23x)'")}`],
  ])
  expect(verify(dist, generated, site)).toEqual([])

  const damage: [file: string, contents: string | undefined, problem: string][] = [
    ["/robots.txt", undefined, "Missing /robots.txt"],
    ["/docs/index.html", undefined, "Missing page /docs"],
    ["/docs.md", "## Old", "Missing or outdated Markdown /docs.md"],
    ["/api.json", "[]", "/api.json differs from the current API catalog"],
    ["/sitemap.xml", `<loc>${site}/docs/other</loc>`, "/sitemap.xml omits /docs"],
    ["/docs/index.html", html.replace('id="start"', 'id="begin"'), "Missing heading /docs#start"],
    ["/docs/index.html", `${html}<p id="start">`, "Duplicate id in /docs/index.html: start"],
    ["/index.html", '<a href="/gone">', "Broken link in /index.html: /gone"],
    ["/index.html", "", "Missing GitHub link in /index.html"],
    ["/docs/index.html", html.replace(repository, "/"), "Missing GitHub link in /docs/index.html"],
    ["/index.html", '<a href="/docs#gone">', "Broken anchor in /index.html: /docs#gone"],
    ["/index.html", '<img src="/gone.png">', "Broken link in /index.html: /gone.png"],
    ["/index.html", '<img srcset="/a.webp 1x, /b.webp 2x">', "Broken link in /index.html: /b.webp"],
    ["/index.html", '<img src="//cdn.test/a.js">', "Remote asset in /index.html: //cdn.test/a.js"],
    ["/index.html", '<a href="javascript:x">', "Unexpected link in /index.html: javascript:x"],
    ["/index.md", "[Gone](/gone)", "Broken link in /index.md: /gone"],
    ["/robots.txt", `Sitemap: ${site}/gone.xml`, `Broken link in /robots.txt: ${site}/gone.xml`],
    ["/style.css", "a{b:url(gone.woff2)}", "Broken link in /style.css: gone.woff2"],
    ["/app.js", 'x="/Users/someone/lapel"', "Local path in /app.js: /Users/someone"],
  ]
  for (const [file, contents, problem] of damage) {
    const damaged = new Map(dist)
    if (contents === undefined) damaged.delete(file)
    else damaged.set(file, contents)
    expect(verify(damaged, generated, site)).toContain(problem)
  }
})
