import assert from "node:assert/strict"
import { appendFileSync, copyFileSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Console, Effect, Fiber } from "effect"
import { agentProject } from "../../../../../tests/agent-project.ts"
import { requestChrome, sessionStatus } from "../../../src/cli/dev/client.ts"
import { dev, launchBrowser } from "../../../src/cli/dev/index.ts"
import { Diagnostic } from "../../../src/cli/protocol.ts"
import { snapshot, sourceRevision } from "../../../src/cli/revision.ts"
import { lastTrace } from "../../../src/cli/trace.ts"
import { warmGraph, warmReport } from "../../../src/cli/warm.ts"

using project = agentProject()
const root = project.path
const entry = join(root, "extension.ts")
const outdir = join(root, "dist")
const id = "Panel/CopyPage"
const cases = join(root, "test/Panel.cases.ts")
const catalog = join(root, "lapel.tests.ts")
// Like Birdfeed, the popup bundles an @import while an automatic content
// script imports the same CSS as text for its shadow root.
const shared = join(root, "overlay.css")
const popup = join(root, "src/Panel.css")
copyFileSync(join(import.meta.dir, "../../shadow/fixture.ts"), join(root, "overlay.ts"))
writeFileSync(shared, "button { --shared: initial-value }")
writeFileSync(popup, `@import "../overlay.css";\n${readFileSync(popup, "utf8")}`)
writeFileSync(
  entry,
  `import { Overlay } from "./overlay.ts"\n${readFileSync(entry, "utf8").replace("yield* Panel", "yield* Panel; yield* Overlay")}`,
)
await using context = await launchBrowser(true)
context.setDefaultTimeout(5000)
const events: string[] = []
const fiber = Effect.runFork(
  dev({ entry, outdir, json: true, headless: true }, async () => context).pipe(
    Effect.provideService(Console.Console, {
      ...console,
      log(message) {
        events.push(JSON.parse(String(message)).event)
      },
    }),
  ),
)
async function accepted(event: string) {
  const revision = sourceRevision(entry)
  const deadline = Date.now() + 15_000
  do {
    const status = events.length ? await sessionStatus(entry) : null
    if (status && !status.stale && status.accepted === revision) {
      assert.equal(events.at(-1), event, events.join(", "))
      return status
    }
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error(`Never observed ${event}. Events: ${events.join(", ")}`)
}
async function styles(extension: string, value: string) {
  const page = await context.newPage()
  try {
    await page.route("https://example.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Overlay</title>",
      }),
    )
    for (const [url, selector] of [
      ["https://example.test/", "fixture-overlay button"],
      [`chrome-extension://${extension}/popup.html`, "#convert button"],
    ] as const) {
      await page.goto(url)
      const actual = await page
        .locator(selector)
        .evaluate((el) => getComputedStyle(el).getPropertyValue("--shared").trim())
      assert.equal(actual, value)
    }
  } finally {
    await page.close()
  }
}
try {
  const initial = await accepted("loaded")
  assert.ok(initial.loaded && initial.extensionId)
  assert.deepEqual(snapshot(entry).importers["overlay.css"], ["overlay.ts", "src/Panel.css"])
  await styles(initial.extensionId, "initial-value")
  const check = () => warmReport(["check", entry, "--changed", "--json"])
  const story = () => warmReport(["test", entry, "--id", id, "--layer", "story", "--json"])
  assert.partialDeepStrictEqual(await check(), { revision: initial.loaded, planOrigin: "dev" })
  assert.partialDeepStrictEqual(await story(), {
    revision: initial.loaded,
    passed: 1,
    stale: false,
  })
  const output = join(outdir, ".lapel")
  const built = statSync(output).ino
  const before = await requestChrome(entry, initial.loaded, id, "chrome", "toolbar")
  assert.equal(before.passed, 1)
  assert.equal((await lastTrace(entry)).revision, initial.loaded)
  writeFileSync(
    cases,
    readFileSync(cases, "utf8").replace("assert.equal(panel.model.busy, false)", "assert.fail()"),
  )
  const edited = await accepted("replanned")
  assert.notEqual(edited.accepted, initial.loaded)
  assert.equal(edited.loaded, initial.loaded)
  assert.equal(edited.built, initial.loaded)
  assert.equal(edited.artifactSha256, initial.artifactSha256)
  assert.equal(statSync(output).ino, built)
  await assert.rejects(
    lastTrace(entry),
    (cause: unknown) => cause instanceof Diagnostic && cause.fields.code === "LAPEL_TRACE_EMPTY",
  )
  await assert.rejects(
    requestChrome(entry, initial.loaded, id, "chrome", "toolbar"),
    (cause: unknown) => cause instanceof Diagnostic && cause.fields.code === "LAPEL_SESSION_STALE",
  )
  assert.partialDeepStrictEqual(await check(), {
    revision: edited.accepted,
    changed: ["test/Panel.cases.ts"],
    planOrigin: "dev",
    checks: { tests: "not-run" },
  })
  assert.partialDeepStrictEqual(await story(), {
    revision: edited.accepted,
    failed: 1,
    stale: false,
  })
  writeFileSync(
    catalog,
    readFileSync(catalog, "utf8").replace("story(id, source, cases.story),", ""),
  )
  const removed = await accepted("replanned")
  assert.ok(removed.accepted)
  assert.partialDeepStrictEqual(await warmGraph(entry), { revision: removed.accepted })
  assert.partialDeepStrictEqual(await story(), { ok: false, code: "NoMatchingTests" })
  assert.deepEqual(events, ["building", "loaded", "replanned", "replanned"])
  const after = await requestChrome(entry, removed.accepted, id, "chrome", "toolbar")
  assert.partialDeepStrictEqual(after, { revision: removed.accepted, passed: 1, stale: false })
  assert.partialDeepStrictEqual(await lastTrace(entry), { revision: initial.loaded, stale: false })

  const saved = readFileSync(catalog, "utf8")
  writeFileSync(catalog, 'throw new Error("private catalog failure")')
  const deadline = Date.now() + 5000
  while (events.at(-1) !== "failed" && Date.now() < deadline) await Bun.sleep(25)
  assert.equal(events.at(-1), "failed")
  assert.partialDeepStrictEqual(await sessionStatus(entry), {
    stale: true,
    accepted: removed.accepted,
    loaded: initial.loaded,
  })
  writeFileSync(catalog, saved)
  await accepted("replanned")
  assert.equal(statSync(output).ino, built)
  writeFileSync(shared, "button { --shared: changed-value }")
  const updated = await accepted("reloaded")
  assert.equal(updated.loaded, updated.accepted)
  assert.notEqual(updated.artifactSha256, initial.artifactSha256)
  await styles(initial.extensionId, "changed-value")
  appendFileSync(join(root, "src/Panel.ts"), "\n// shared by tests and popup")
  await accepted("reloaded")
  console.log(
    "Chrome kept the accepted installation for test edits, then reloaded shared popup and shadow styles and code",
  )
} finally {
  await Effect.runPromise(Fiber.interrupt(fiber))
}
