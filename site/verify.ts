import { join, posix } from "node:path"
import { inspectHtml } from "pagegraph"
import { build } from "./build.ts"
import { repository } from "./identity.ts"
import type { Page } from "./reference.ts"

const machineFiles = [
  "/404.html",
  "/index.html",
  "/index.md",
  "/api.json",
  "/llms.txt",
  "/llms-full.txt",
  "/robots.txt",
  "/sitemap.xml",
]

const localPath =
  /file:\/\/\/(?!\*)|(?:\/Users|\/home|[A-Z]:\\Users)[/\\][\w.-]+|\/(?:private\/tmp|var\/folders)\//

export function verifyHead(url: string, html: string) {
  const { issues, canonical, robots, jsonLd } = inspectHtml(url, 200, html)
  const problems = [...issues]
  if (canonical !== url) problems.push(`Expected canonical URL ${url}`)
  if (/\b(noindex|none)\b/i.test(robots ?? "")) problems.push("Page blocks indexing")
  if (
    new URL(url).pathname === "/" &&
    !jsonLd.some((node) => node.type === "SoftwareApplication" && node.valid)
  ) {
    problems.push("Missing valid SoftwareApplication data")
  }
  return problems.map((problem) => `${url}: ${problem}`)
}

/** Check Blume's output, keyed by absolute URL path, against the generated pages. */
export function verify(
  dist: ReadonlyMap<string, string>,
  { pages, files }: { pages: readonly Page[]; files: ReadonlyMap<string, string> },
  site: string,
) {
  const problems = new Set<string>()
  const links: { from: string; to: string }[] = []
  const ids = new Map<string, Set<string>>()

  for (const file of machineFiles) if (!dist.has(file)) problems.add(`Missing ${file}`)
  if (dist.get("/api.json") !== files.get("public/api.json")) {
    problems.add("/api.json differs from the current API catalog")
  }

  for (const [file, text] of dist) {
    const leak = localPath.exec(text)
    if (leak) problems.add(`Local path in ${file}: ${leak[0]}`)
    if (file.endsWith(".html")) ids.set(file, readHtml(file, text))
    else if (file.endsWith(".md")) readMarkdown(file, text)
    else if (file.endsWith(".css")) {
      // Quoted values are read whole, so url() inside an SVG data URI is not a link.
      for (const [, , quoted, bare] of text.matchAll(/url\((?:(["'])(.*?)\1|([^"')]+))\)/g)) {
        links.push({ from: file, to: quoted ?? bare ?? "" })
      }
    }
    // Agents follow absolute URLs in these formats. Braces mark a URL template.
    if (/\.(?:md|txt|xml|json)$|\/api-catalog$/.test(file)) {
      // A linkset anchor names the base of an API, which has no file of its own.
      const urls = text.replace(/"anchor": "[^"]*"/g, "")
      for (const [url] of urls.matchAll(/https?:\/\/[^\s"'<>()[\]`\\]+/g)) {
        if (url.startsWith(`${site}/`) && !url.includes("{")) {
          links.push({ from: file, to: url.replace(/[.,;:]+$/, "") })
        }
      }
    }
  }

  function readHtml(file: string, html: string) {
    const found = new Set<string>()
    let hasRepositoryLink = false
    const add = (to: string | null) => to !== null && links.push({ from: file, to })
    new HTMLRewriter()
      .on("[id]", {
        element(element) {
          const id = element.getAttribute("id") ?? ""
          if (found.has(id)) problems.add(`Duplicate id in ${file}: ${id}`)
          found.add(id)
        },
      })
      .on("[href]", { element: (element) => void add(element.getAttribute("href")) })
      .on('a[aria-label="Open Lapel on GitHub"]', {
        element(element) {
          if (element.getAttribute("href") === repository) hasRepositoryLink = true
        },
      })
      .on("[src]", {
        element(element) {
          const src = element.getAttribute("src") ?? ""
          if (/^(?:https?:)?\/\//.test(src)) problems.add(`Remote asset in ${file}: ${src}`)
          add(src)
        },
      })
      .on("[srcset]", {
        element(element) {
          for (const candidate of (element.getAttribute("srcset") ?? "").split(",")) {
            add(candidate.trim().split(/\s/)[0] ?? "")
          }
        },
      })
      .on('meta[content^="http"]', {
        element: (element) => void add(element.getAttribute("content")),
      })
      .transform(html)
    if (file.endsWith("/index.html") && !hasRepositoryLink) {
      problems.add(`Missing GitHub link in ${file}`)
    }
    return found
  }

  function readMarkdown(file: string, markdown: string) {
    Bun.markdown.render(markdown, {
      link(_, { href }) {
        links.push({ from: file, to: href })
        return ""
      },
      image(_, { src }) {
        links.push({ from: file, to: src })
        return ""
      },
    })
  }

  for (const page of pages) {
    const html = ids.get(`${page.path}/index.html`)
    if (!html) problems.add(`Missing page ${page.path}`)
    if (dist.get(`${page.path}.md`) !== files.get(`content/${page.file}`)) {
      problems.add(`Missing or outdated Markdown ${page.path}.md`)
    }
    const url = site + page.path
    if (!dist.get("/sitemap.xml")?.includes(`<loc>${url}</loc>`)) {
      problems.add(`/sitemap.xml omits ${page.path}`)
    }
    if (!dist.get("/llms.txt")?.includes(`](${url})`)) problems.add(`/llms.txt omits ${page.path}`)
    Bun.markdown.render(
      page.markdown,
      {
        heading(_, { id = "" }) {
          if (html && !html.has(id)) problems.add(`Missing heading ${page.path}#${id}`)
          return ""
        },
      },
      { headings: { ids: true } },
    )
  }

  for (const { from, to } of links) {
    const url = to.startsWith(site) ? to.slice(site.length) || "/" : to
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) {
      if (!/^(?:https?|data|mailto):/i.test(url)) problems.add(`Unexpected link in ${from}: ${to}`)
      continue
    }
    const [, pathname = "", hash] = /^([^?#]*)[^#]*(?:#(.*))?$/.exec(url) ?? []
    const path = pathname && posix.resolve(posix.dirname(from), decodeURI(pathname))
    const target = pathname
      ? [path, posix.join(path, "index.html")].find((file) => dist.has(file))
      : from
    if (!target) problems.add(`Broken link in ${from}: ${to}`)
    else if (hash && ids.has(target) && !ids.get(target)?.has(decodeURIComponent(hash))) {
      problems.add(`Broken anchor in ${from}: ${to}`)
    }
  }
  return [...problems].sort()
}

if (import.meta.main) {
  const { default: config } = await import("./blume.config.ts")
  const directory = join(import.meta.dir, "dist")
  const dist = new Map<string, string>()
  for (const name of new Bun.Glob("**/*").scanSync({ cwd: directory, dot: true })) {
    dist.set(`/${name}`, await Bun.file(join(directory, name)).text())
  }
  const site = config.deployment && "site" in config.deployment && config.deployment.site
  if (!site) throw new Error("Set deployment.site in blume.config.ts")
  const generated = build()
  const problems = verify(dist, generated, site)
  for (const route of ["/", ...generated.pages.map((page) => page.path)]) {
    const html = dist.get(posix.join(route, "index.html"))
    if (html) problems.push(...verifyHead(site + route, html))
  }
  if (problems.length > 0) {
    console.error(problems.join("\n"))
    console.error(`\n${problems.length} problems in site/dist`)
    process.exit(1)
  }
  console.log(`Verified ${generated.pages.length} pages and ${dist.size} files in site/dist`)
}
