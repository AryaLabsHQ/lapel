import { existsSync, readFileSync } from "node:fs"
import { dirname, join, normalize } from "node:path"
import { type Page, root } from "./reference.ts"

const chapters = {
  "Get started": [
    "starters",
    "tooling",
    "porting",
    "capabilities",
    "doctor",
    "dev",
    "agent",
    "explain",
  ],
  Build: ["runtime", "chrome", "panel-state", "persistent-state"],
  Test: [
    "browser-tests",
    "installed",
    "fixtures",
    "journeys",
    "visual",
    "diagnostics",
    "browser-errors",
    "trace",
  ],
  Verify: ["verification", "offline", "safari-verification", "releases"],
}

export function guides(): Page[] {
  const files = [...new Bun.Glob("**/*.md").scanSync({ cwd: join(root, "docs") })].sort()
  const sections = Object.entries(chapters).flatMap(([section, entries]) =>
    entries.map((name) => ({ name, section })),
  )
  const known = new Set(sections.map(({ name }) => name))
  for (const file of files) {
    const name = file.slice(0, -3)
    if (!known.has(name)) sections.push({ name, section: "More guides" })
  }
  return sections.map(({ name, section }) => {
    const source = name === "porting" ? "examples/markdown-it/PORTING.md" : `docs/${name}.md`
    const markdown = readFileSync(join(root, source), "utf8")
    const title = /^# (.+)$/m.exec(markdown)?.[1]
    if (!title) throw new Error(`Missing title in ${source}`)
    return { path: `/docs/${name}/`, title, section, markdown, source }
  })
}

export const encodeText = Bun.escapeHTML

const options = { headings: { ids: true }, noHtmlBlocks: true, noHtmlSpans: true, tasklists: false }

export function render(page: Page) {
  const headings: { title: string; id: string }[] = []
  const columns: string[] = []
  const labels: string[] = []
  let column = 0
  Bun.markdown.render(
    page.markdown,
    {
      th(label) {
        columns.push(label)
      },
      td() {
        labels.push(columns[column++] ?? "")
      },
      tr() {
        column = 0
      },
      table() {
        columns.length = 0
      },
      heading(title, { level, id }) {
        if (level === 2 && id) headings.push({ title, id })
      },
    },
    options,
  )
  const html = Bun.markdown.html(page.markdown, options)
  const body = new HTMLRewriter()
    // Repeat column headings when a small screen stacks the cells into a list.
    .on("td", {
      element(cell) {
        cell.setAttribute("data-heading", labels.shift() ?? "")
      },
    })
    .on("a", {
      element(link) {
        const href = link.getAttribute("href") ?? ""
        if (/^(?:https?:\/\/|#|\/)/.test(href)) return
        const [file, hash] = href.split("#")
        const parent = dirname(page.source ?? page.path.slice(1, -1))
        const source = normalize(join(parent, file ?? ""))
        if (source === "examples/markdown-it/PORTING.md") {
          link.setAttribute("href", `/docs/porting/${hash ? `#${hash}` : ""}`)
          return
        }
        if (source.startsWith("docs/") && source.endsWith(".md")) {
          link.setAttribute("href", `/${source.slice(0, -3)}/${hash ? `#${hash}` : ""}`)
          return
        }
        if (source.startsWith("..") || !existsSync(join(root, source))) {
          throw new Error(`${page.path} refers to missing source ${href}`)
        }
        // Source links in the private checkout are useful as paths, never as public URLs.
        link.removeAndKeepContent()
        link.after(` <code class="source">${encodeText(source)}</code>`, { html: true })
      },
    })
    .transform(html)
  return { body, headings }
}

export function validate(files: ReadonlyMap<string, string | Uint8Array>) {
  const targets = new Set(files.keys())
  const links: [string, string][] = []
  for (const [name, file] of files) {
    if (typeof file !== "string" || !name.endsWith(".html")) continue
    const route = name.replace(/index\.html$/, "")
    targets.add(route)
    new HTMLRewriter()
      .on("*", {
        element(element) {
          const id = element.getAttribute("id")
          if (id) {
            if (targets.has(`${route}#${id}`)) throw new Error(`Duplicate anchor ${route}#${id}`)
            targets.add(`${route}#${id}`)
          }
          const url = element.getAttribute("href") ?? element.getAttribute("src")
          if (url === null) return
          if (element.tagName === "a" && /^https?:\/\//.test(url)) return
          links.push([route, url.startsWith("#") ? route + url : url])
        },
      })
      .transform(file)
  }
  for (const [source, target] of links) {
    if (!targets.has(target)) throw new Error(`Broken link from ${source} to ${target}`)
  }
}
