import { expect, test } from "bun:test"
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { workspace } from "../cli/browser-surfaces-project.ts"
import { deferredProject } from "./workspace.ts"

const cli = join(import.meta.dir, "../../src/cli/lapel.ts")
async function run(cwd: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, cli, ...args, "--json"], { cwd, stdout: "pipe" })
  return JSON.parse(await new Response(child.stdout).text())
}

test("the CLI follows a compute action to its handler and names a page that cannot split", async () => {
  using temp = workspace()
  const cwd = deferredProject(temp.path)
  const broken = deferredProject(temp.path, "broken")
  appendFileSync(join(broken, "page.ts"), 'import "./details.ts"\n')
  const [catalog, trace, failure] = await Promise.all([
    run(cwd, "inspect"),
    run(cwd, "explain", "Highlighter/highlight"),
    run(broken, "build"),
  ])
  expect(catalog.compute).toEqual([
    {
      id: "Highlighter",
      entry: "highlighter.ts",
      file: "compute/Highlighter.js",
      actions: ["fail", "highlight", "interruptions", "wait"].map((name) => `Highlighter/${name}`),
    },
  ])
  expect(catalog.nodes).toContainEqual(
    expect.objectContaining({
      id: "Highlighter/highlight",
      type: "Browser.ComputeAction",
      host: "compute",
      implementation: "highlighter.ts",
    }),
  )
  expect(trace).toMatchObject({
    type: "Browser.ComputeAction",
    actions: [{ handler: { file: "highlighter.ts", name: "highlight" } }],
    permissions: [],
    unknowns: [],
  })
  expect(failure).toMatchObject({
    ok: false,
    code: "LAPEL_LAZY_MODULE",
    phase: "build",
    resource: "Page",
    field: "lazyModules",
  })
})
