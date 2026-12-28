import { readFileSync } from "node:fs"
import { join } from "node:path"
import { guides, validate } from "./guides.ts"
import { article, guideIndex, home, layout, rawPath } from "./layout.ts"
import { apiPages, catalog, cliPage } from "./reference.ts"

export function build() {
  const docs = guides()
  const api = catalog()
  const pages = [guideIndex(docs), ...docs, ...apiPages(api), cliPage()]
  const files = new Map<string, string | Uint8Array>()
  for (const asset of ["style.css", "lapel.svg", "tempo-popup.png", "tempo-essay.png"]) {
    files.set(`/${asset}`, readFileSync(join(import.meta.dir, asset)))
  }
  files.set("/index.html", home())
  files.set(
    "/404.html",
    layout(
      "Page not found",
      '<main id="main" class="wrap"><h1>Page not found</h1><p>Try the <a href="/docs/">guide index</a> or the <a href="/api/">API reference</a>.</p></main>',
    ),
  )
  files.set("/api.json", JSON.stringify(api, null, 2))
  files.set(
    "/llms.txt",
    [
      "# Lapel",
      "> Build Manifest V3 extensions for desktop Chrome, Firefox and Safari with Bun and Effect.",
      "## Documentation",
      pages.map(({ title, path }) => `- [${title}](${rawPath(path)})`).join("\n"),
      "## Reference data",
      "- [API catalog](/api.json)\n- [All documentation](/llms-full.txt)",
    ].join("\n\n"),
  )
  files.set("/llms-full.txt", pages.map((page) => page.markdown).join("\n\n---\n\n"))
  for (const page of pages) {
    if (files.has(rawPath(page.path))) throw new Error(`Duplicate page ${page.path}`)
    files.set(rawPath(page.path), page.markdown)
    files.set(`${page.path}index.html`, article(page, pages))
  }
  validate(files)
  return files
}

if (import.meta.main) {
  const files = build()
  const output = join(import.meta.dir, "dist")
  for (const [name, contents] of files) await Bun.write(join(output, name), contents)
  console.log(`Built and validated ${files.size} files in site/dist`)
}
