import { join } from "node:path"
import { api } from "../packages/lapel/src/cli/discovery/api.ts"

export const root = join(import.meta.dir, "..")

export function catalog() {
  const result = api()
  if (!("symbols" in result)) throw new Error("Expected the full API catalog")
  return result
}

export type Page = {
  /** Public route without a trailing slash, the form Blume uses for canonical URLs. */
  path: string
  /** Path under site/content/. */
  file: string
  title: string
  /** Page body. Blume renders the title as the level-one heading. */
  markdown: string
}

const fence = (source: string, language = "ts") =>
  [`\`\`\`${language}`, source.trim(), "```"].join("\n")

/** The catalog and CLI help are plain text. Code spans keep smart punctuation off their literals. */
const prose = (text: string) =>
  text.replace(
    /`[^`]*`|--[a-z][\w-]*|[\w-]*<[a-z][\w-]*>|"[^"]*"|[\w.]+\(\.{3}\)(?:\.\w+\(\))*/g,
    (literal) => (literal.startsWith("`") ? literal : `\`${literal}\``),
  )

export function apiPages({ symbols, version, effectVersion }: ReturnType<typeof catalog>) {
  const modules = Map.groupBy(symbols, (entry) => entry.module)
  const pages: Page[] = []
  const links = new Map<string, string>()
  const path = (module: string) => `/api/${module.split("/").slice(1).join("/")}`
  // Use the renderer's own duplicate-heading rules for names like Clipboard and clipboard.
  for (const [module, entries] of modules) {
    Bun.markdown.render(
      entries.map(({ symbol }) => `## ${symbol}`).join("\n"),
      {
        heading(title, { id }) {
          links.set(title, `[${title}](${path(module)}#${id})`)
        },
      },
      { headings: { ids: true } },
    )
  }
  function linked(names: readonly string[]) {
    return names
      .map((name) => {
        const link = links.get(name)
        if (!link) throw new Error(`Missing API reference for ${name}`)
        return link
      })
      .join(", ")
  }
  const index = [
    `This checkout uses Lapel ${version} and Effect ${effectVersion}. Look up a symbol from your installed version with \`bun lapel api Browser.ContentScript --json\`. The [JSON catalog](/api.json) includes source locations, permission costs and testing tools.`,
  ]
  for (const [module, entries] of modules) {
    const content: string[] = []
    index.push(`## ${module}`, linked(entries.map(({ symbol }) => symbol)))
    for (const entry of entries) {
      content.push(
        `## ${entry.symbol}`,
        prose(entry.description),
        fence(entry.signature),
        `**Runs in** ${entry.hosts.join(", ")}  \n**Permissions** ${entry.permissions.join(", ") || "None listed"}  \n**Source** \`${entry.source}\``,
      )
      if (entry.receiver) content.push(`**Receiver** ${linked([entry.receiver])}`)
      if (entry.methods) content.push("### Methods", fence(entry.methods.join("\n")))
      content.push("### Example", fence(entry.example))
      if (entry.commonErrors.length) {
        content.push(
          "### Common errors",
          entry.commonErrors.map((line) => `- ${prose(line)}`).join("\n"),
        )
      }
      if (entry.testTools.length) content.push(`**Test with** ${linked(entry.testTools)}`)
      if (entry.related.length) content.push(`**Related** ${linked(entry.related)}`)
    }
    pages.push({
      path: path(module),
      // A flat folder lists the modules side by side instead of nesting one-page groups.
      file: `api/${module.split("/").slice(1).join("-")}.md`,
      title: module,
      markdown: content.join("\n\n"),
    })
  }
  pages.unshift({
    path: "/api",
    file: "api/index.md",
    title: "API reference",
    markdown: index.join("\n\n"),
  })
  return pages
}

function help(...commands: string[]) {
  const result = Bun.spawnSync(
    [process.execPath, "packages/lapel/src/cli/lapel.ts", ...commands, "--help"],
    { cwd: root, env: { ...Bun.env, NO_COLOR: "1", FORCE_COLOR: "0" } },
  )
  if (!result.success) throw new Error(result.stderr.toString())
  return result.stdout.toString()
}

function options(lines: string) {
  return lines
    .trim()
    .split("\n")
    .map((line) => {
      const [option, description] = line.trim().split(/\s{2,}/, 2)
      return `- \`${option}\`${description ? ` ${prose(description)}` : ""}`
    })
    .join("\n")
}

export function cliPage(): Page {
  const output = help()
  const [globals, commands] = output.split("SUBCOMMANDS\n")
  if (!globals || !commands) throw new Error("Missing list of Lapel subcommands")
  const content = [
    "Run `bun lapel` inside a trusted project. Use `bun lapel <command> --help` for the options available in the installed version.",
  ]
  for (const row of commands.trimEnd().split("\n")) {
    const [, name, description] = /^\s+([\w-]+)\s+(.+)$/.exec(row) ?? []
    if (!name || !description) throw new Error(`Unexpected command help: ${row}`)
    const details = help(name).split("USAGE\n")[1]?.split("GLOBAL FLAGS")[0]?.trim()
    if (!details?.startsWith(`lapel ${name}`)) throw new Error(`Missing usage for ${name}`)
    const [usage, ...groups] = details.split("\n\n")
    content.push(`## ${name}`, description, fence(`bun ${usage}`, "sh"))
    for (const group of groups) {
      const [title, ...rows] = group.split("\n")
      if (title !== "FLAGS" && title !== "ARGUMENTS")
        throw new Error(`Unexpected help section ${title}`)
      content.push(title === "FLAGS" ? "### Flags" : "### Arguments", options(rows.join("\n")))
    }
  }
  const common = globals.split("GLOBAL FLAGS")[1]
  if (!common) throw new Error("Missing global flags")
  content.push("## Global flags", options(common))
  return {
    path: "/cli",
    file: "cli/index.md",
    title: "CLI reference",
    markdown: content.join("\n\n"),
  }
}
