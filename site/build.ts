import { rmSync } from "node:fs"
import { join, normalize } from "node:path"
import { descriptions } from "./descriptions.ts"
import { guides, sections, validate } from "./guides.ts"
import { apiPages, catalog, cliPage, type Page } from "./reference.ts"

const meta = (value: { title?: string; pages: string[] }) =>
  `export default ${JSON.stringify(value, null, 2)}\n`

const routeOf = (file: string) =>
  `/${file.replace(/\.md$/, "").replace(/\([^)]*\)\//g, "")}`.replace(/\/index$/, "")

function source({ path, file, title, markdown }: Page) {
  const fields = {
    title,
    description: descriptions[path] ?? title,
    ...(routeOf(file) !== path && { slug: path.slice(1) }),
  }
  // JSON strings are valid YAML and keep package names and colons quoted.
  const frontmatter = Object.entries(fields).map(
    ([key, value]) => `${key}: ${JSON.stringify(value)}`,
  )
  return ["---", ...frontmatter, "---", "", markdown.trim(), ""].join("\n")
}

/** The documentation pages and Blume's source files, keyed by their path under site/. */
export function build() {
  const api = catalog()
  const reference = apiPages(api)
  const pages = [...guides(), ...reference, cliPage()]
  validate(pages, ["/api.json"])
  const files = new Map(pages.map((page) => [`content/${page.file}`, source(page)]))
  const chapters = sections()
  files.set("content/meta.ts", meta({ pages: ["docs", "api", "cli"] }))
  files.set("content/docs/meta.ts", meta({ pages: ["index", ...chapters.map(({ key }) => key)] }))
  for (const { key, title, names } of chapters) {
    files.set(`content/docs/(${key})/meta.ts`, meta({ title, pages: names }))
  }
  files.set(
    "content/api/meta.ts",
    meta({ pages: reference.map(({ file }) => file.slice("api/".length, -".md".length)) }),
  )
  files.set("public/api.json", JSON.stringify(api, null, 2))
  return { pages, files }
}

const manifest = "content/.generated.json"

/** Write the files and remove earlier output that is no longer generated. Other files stay. */
export async function write(files: ReadonlyMap<string, string>, directory: string) {
  const record = Bun.file(join(directory, manifest))
  const previous: unknown = (await record.exists()) ? await record.json() : []
  if (!Array.isArray(previous) || !previous.every(isContentFile)) {
    throw new Error(`Unexpected entries in ${record.name}. Delete that file and generate again.`)
  }
  for (const name of previous) {
    if (!files.has(name)) rmSync(join(directory, name), { force: true })
  }
  const owned = [...files.keys()].filter(isContentFile)
  // Record ownership first so an interrupted run can still be cleaned up.
  await Bun.write(record, JSON.stringify(owned, null, 2))
  for (const [name, contents] of files) await Bun.write(join(directory, name), contents)
}

const isContentFile = (name: unknown): name is string =>
  typeof name === "string" &&
  /^content\/(?:.+\.md|(?:.+\/)?meta\.ts)$/.test(name) &&
  normalize(name) === name

if (import.meta.main) {
  const { files } = build()
  await write(files, import.meta.dir)
  console.log(`Generated and validated ${files.size} files for Blume`)
}
