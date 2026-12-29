import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Console, Effect, Fiber } from "effect"
import { sessionStatus } from "../../src/cli/dev/client.ts"
import { dev, launchBrowser } from "../../src/cli/dev/index.ts"
import { sourceRevision } from "../../src/cli/revision.ts"
import { workspace } from "../cli/browser-surfaces-project.ts"
import { deferredProject } from "./workspace.ts"

// An edit to code that only a compute worker or a lazy module uses still rebuilds and reloads.
using temp = workspace()
const cwd = deferredProject(temp.path)
const entry = join(cwd, "extension.ts")
await using context = await launchBrowser(true)
context.setDefaultTimeout(5000)
const events: string[] = []
const fiber = Effect.runFork(
  dev({ entry, outdir: join(cwd, "dist"), json: true, headless: true }, async () => context).pipe(
    Effect.provideService(Console.Console, {
      ...console,
      log: (message) => events.push(String(message)),
    }),
  ),
)

async function loaded() {
  const revision = sourceRevision(entry)
  const deadline = Date.now() + 15_000
  do {
    const status = events.length ? await sessionStatus(entry) : null
    if (status && !status.stale && status.loaded === revision) return
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error(`The edit never loaded\n${events.join("\n")}`)
}
async function edit(file: string, from: string, to: string) {
  const path = join(cwd, file)
  const text = readFileSync(path, "utf8")
  assert.ok(text.includes(from))
  writeFileSync(path, text.replace(from, to))
  await loaded()
}
async function run(command: string, expected: string) {
  const page = await context.newPage()
  try {
    await page.goto("chrome://newtab")
    await page.getByLabel("Code").fill("later")
    await page.getByRole("button", { name: command, exact: true }).click()
    await page.locator("#result", { hasText: expected }).waitFor()
  } finally {
    await page.close()
  }
}

try {
  await loaded()
  await run("highlight", "plain")
  await edit("grammar.ts", '"return"', '"return", "later"')
  await run("highlight", "keyword")
  await run("export", "exported-by-lazy-module 1 words")
  await edit("exporter.ts", "exported-by-lazy-module", "exported-after-edit")
  await run("export", "exported-after-edit 1 words")
  console.log("Dev reloaded edits to a compute worker's module and a lazy module")
} finally {
  await Effect.runPromise(Fiber.interrupt(fiber))
}
