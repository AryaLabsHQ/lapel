import { cpSync } from "node:fs"
import { basename, join } from "node:path"
import { project } from "../cli/browser-surfaces-project.ts"

const fixture = new Set([
  ...["count.ts", "details.css", "details.ts", "exporter.ts", "extension.ts", "grammar.ts"],
  ...["highlighter.ts", "messages.ts", "page.css", "page.ts", "popup.ts", "resources.ts"],
])

/** Copy the fixture into a project of its own, so a check can edit it or run the CLI there. */
export function deferredProject(parent: string, name = "deferred") {
  const cwd = project(parent, name, {})
  cpSync(import.meta.dir, cwd, {
    recursive: true,
    filter: (path) => path === import.meta.dir || fixture.has(basename(path)),
  })
  cpSync(join(import.meta.dir, "cases.ts"), join(cwd, "lapel.tests.ts"))
  return cwd
}
