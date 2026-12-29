import { expect, test } from "bun:test"
import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { Script } from "node:vm"
import { Extension } from "@lapeljs/core"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import { build } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { Locator } from "effect/ui/testing"
import { automatic } from "../chrome-entries/resources.ts"
import navigating, { commands, component, Message, mount, Overlay } from "./fixture.ts"
import prepared from "./prepared.ts"
import { Reader } from "./reader.ts"
import { Background, Private } from "./shared.ts"

test("automatic commands plan content bindings and only the overlay bundles its renderer", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "shadow-"))
  const outdir = join(temp.path, "dist")
  const extension = Extension.at(
    Extension.make("Demo", { name: "Demo", version: "1" }, Effect.all([Overlay, Reader])),
    import.meta.url,
  )
  const graph = await Effect.runPromise(build(extension, { outdir }))
  expect(graph.manifest.permissions).toEqual([])
  expect(graph.scripts.find(({ id }) => id === "Overlay")).toMatchObject({
    shadow: true,
    entries: [
      { id: "Overlay/Read", kind: "command", bindings: ["Document"] },
      { id: "Overlay/Write", kind: "command", bindings: [] },
      { id: "Overlay/start", kind: "start", bindings: ["Navigation"] },
    ],
  })
  expect(graph.bindings).toContainEqual(
    expect.objectContaining({
      from: "Overlay/Read",
      operation: "use",
      to: "Document",
      host: "content",
    }),
  )
  const script = await Bun.file(join(outdir, "content/Overlay.js")).text()
  expect(script).toContain("lapel:shadow-mounts")
  expect(script.includes("effect/ui/html/Html/Host")).toBe(true)
  expect(script).toContain("rgb(12, 34, 56)")
  expect(script).not.toContain(import.meta.dir)
  const reader = await Bun.file(join(outdir, "content/Reader.js")).text()
  expect(reader.includes("lapel:shadow-mounts")).toBe(false)
  expect(reader.includes("effect/ui/html/Html/Host")).toBe(false)
  expect(reader).not.toContain("fixture-overlay")
})

test("a compiled worker can import a shared resource module that declares overlay commands", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "worker-"))
  const outdir = join(temp.path, "dist")
  const extension = Extension.at(
    Extension.make("Demo", { name: "Demo", version: "1" }, Effect.all([Background, Private])),
    import.meta.url,
  )
  await Effect.runPromise(build(extension, { outdir }))
  const worker = await Bun.file(join(outdir, "worker.js")).text()
  const context = { queueMicrotask, ready: "" }
  new Script(worker).runInNewContext(context)
  expect(context.ready).toBe("Private/Read")
  expect(worker.includes("lapel:shadow-mounts")).toBe(false)
  expect(worker.includes("effect/ui/html/Html/Host")).toBe(false)
})

test("commands retain the Effect UI scheduling policy and declaration identity", () => {
  expect(commands.Read.make({ prefix: "" }).mode).toBe("switch")
  expect(commands.Write.make().mode).toBe("queue")
  const other = Chrome.Overlay("Overlay", automatic)
  expect(() => other.implement({ component, commands, mount })).toThrow("own command table")
  expect(() =>
    Overlay.implement({ component, commands, mount: { ...mount, host: "script" } }),
  ).toThrow("Invalid shadow mount")
  expect(() =>
    Overlay.commands(
      Message,
      {
        // @ts-expect-error Invalid scheduling policies also fail for JavaScript consumers.
        Save: { mode: "parallel", uses: {}, run: () => Effect.never },
      },
      { onDefect: () => Message.Failed() },
    ),
  ).toThrow("Invalid command mode")
})

test("BrowserTest.overlay runs the prepared fixture entry and releases it on leaving", async () => {
  for (const [mode, mounted] of [
    ["Read this", true],
    ["decline", false],
    ["pending", false],
  ] as const) {
    const dataset: Record<string, string> = { mode }
    // The DOM is the test's choice. Preparation reads only the root element's data.
    const document = { documentElement: { dataset } } as unknown as Document
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* BrowserTest.overlay(prepared, {
            bindings: [BrowserTest.document(document)],
          })
          if (mode !== "pending") expect(yield* app.mounted).toBe(mounted)
          if (mounted) yield* app.play.expect(Locator.text(mode)).toExist()
          yield* app.unmount
          expect(yield* app.mounted).toBe(mounted)
          expect("released" in dataset).toBe(true)
          expect("interrupted" in dataset).toBe(mode === "pending")
        }),
      ),
    )
  }
})

test("BrowserTest.overlay names Chrome.navigation, which has no fixture", async () => {
  const error = await Effect.runPromise(
    Effect.scoped(
      Effect.flip(
        BrowserTest.overlay(navigating, {
          // Never read: the fixtures are checked before the entry runs.
          bindings: [BrowserTest.document({} as Document)],
        }),
      ),
    ),
  )
  expect(error).toMatchObject({
    _tag: "FixtureError",
    message: "Missing overlay fixture: Navigation",
  })
})
