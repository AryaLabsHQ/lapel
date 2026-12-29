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
  Build: ["runtime", "chrome", "new-tab", "panel-state", "persistent-state"],
  Test: [
    "browser-tests",
    "installed",
    "fixtures",
    "journeys",
    "visual",
    "diagnostics",
    "browser-errors",
    "trace",
    "benchmark",
  ],
  Verify: ["verification", "offline", "safari-verification", "releases"],
}

/** Guides in sidebar order. Every Markdown file under docs/ becomes a page. */
export function sections() {
  const known = new Set(Object.values(chapters).flat())
  const others = [...new Bun.Glob("**/*.md").scanSync({ cwd: join(root, "docs") })]
    .map((file) => file.slice(0, -3))
    .filter((name) => !known.has(name))
    .sort()
  return Object.entries({ ...chapters, "More guides": others })
    .filter(([, names]) => names.length > 0)
    .map(([title, names]) => ({ title, names, key: title.toLowerCase().replaceAll(" ", "-") }))
}

export function guides(): Page[] {
  const pages = [
    { path: "/docs", file: "docs/index.md", source: "site/overview.md" },
    ...sections().flatMap(({ key, names }) =>
      names.map((name) => ({
        path: `/docs/${name}`,
        // Blume groups a parenthesized folder in the sidebar and leaves it out of the URL.
        file: `docs/(${key})/${name}.md`,
        source: name === "porting" ? "examples/markdown-it/PORTING.md" : `docs/${name}.md`,
      })),
    ),
  ]
  const routes = new Map(pages.map(({ source, path }) => [source, path]))
  return pages.map((page) => {
    const [, title, body] =
      /^# (.+)\n+([\s\S]*)$/.exec(readFileSync(join(root, page.source), "utf8")) ?? []
    if (!title || !body) throw new Error(`Missing title in ${page.source}`)
    return {
      ...page,
      title,
      markdown: resolveLinks(body, page.source, routes),
    }
  })
}

const code = /^ *(`{3,}|~{3,})[\s\S]*?^ *\1[`~]* *$|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\2(?!`)/
const link = /\[((?:[^[\]`]|`[^`]*`)*)\]\(([^()\s]+)\)/
const codeOrLink = new RegExp(`${code.source}|${link.source}`, "gm")

/** Point links between guides at their routes and show checkout files as local paths. */
export function resolveLinks(markdown: string, from: string, routes: ReadonlyMap<string, string>) {
  return markdown.replace(codeOrLink, (match, _fence, _ticks, label, href?: string) => {
    if (href === undefined || /^(?:https?:\/\/|#)/.test(href)) return match
    const [file = "", hash] = href.split("#")
    const anchor = hash ? `#${hash}` : ""
    if (file.startsWith("/")) return `[${label}](${file.replace(/(?<=.)\/$/, "")}${anchor})`
    const source = normalize(join(dirname(from), file))
    const route = routes.get(source)
    if (route) return `[${label}](${route}${anchor})`
    if (source.startsWith("..") || !existsSync(join(root, source))) {
      throw new Error(`${from} refers to missing source ${href}`)
    }
    // Source links in the private checkout are useful as paths, never as public URLs.
    return `${label} \`${source}\``
  })
}

/** Check the generated Markdown with a full parser, including links the rewrite cannot read. */
export function validate(
  pages: readonly Pick<Page, "path" | "markdown">[],
  assets: readonly string[],
) {
  const targets = new Set(["/", ...assets])
  const links: [string, string][] = []
  for (const { path, markdown } of pages) {
    if (targets.has(path)) throw new Error(`Duplicate page ${path}`)
    targets.add(path)
    Bun.markdown.render(
      markdown,
      {
        heading(_, { id }) {
          targets.add(`${path}#${id}`)
          return ""
        },
        link(_, { href }) {
          if (!/^https?:\/\//.test(href)) links.push([path, href])
          return ""
        },
        image(_, { src }) {
          links.push([path, src])
          return ""
        },
        html(html) {
          throw new Error(`Raw HTML in ${path}: ${html}`)
        },
      },
      { headings: { ids: true } },
    )
  }
  for (const [path, href] of links) {
    if (!targets.has(href.startsWith("#") ? path + href : href)) {
      throw new Error(`Broken link from ${path} to ${href}`)
    }
  }
}
