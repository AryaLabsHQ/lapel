import { expect, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as BrowserTest from "@lapeljs/core/browser/testing"
import { build, plan } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator } from "effect/ui/html/testing"
import * as Binding from "../../src/binding.ts"
import { declarations } from "../../src/plan.ts"
import { Mark } from "../build/page.ts"
import { Save } from "./actions.ts"

const firefox = Firefox.Target({ id: "example@lapel.example" })
const metadata = {
  name: "Example",
  version: "1",
  targets: [Chrome.Target(), firefox, Safari.Target()],
}
const command = Browser.Command("mark", { description: "Mark" }, Mark)
const menu = Browser.ContextMenu("mark", { title: "Save", contexts: ["page"] }, Save)
const extension = Extension.make(
  "Example",
  metadata,
  Browser.matchCapability(Browser.Capability.serviceWorker, {
    supported: command,
    unsupported: menu,
  }),
)

test("a portable graph keeps target-specific declarations and reasons separate", async () => {
  const graph = await Effect.runPromise(Extension.plan(extension))
  expect(graph.targets.map(({ target }) => target)).toEqual(metadata.targets)
  for (const view of graph.targets) expect(view).not.toHaveProperty("manifest")
  expect(graph.targets[1]?.permissions.contextMenus).toEqual(["mark → invoke → Page/Save"])
  const before = JSON.stringify(graph)
  const chrome = await Effect.runPromise(Chrome.compile(graph))
  const fx = await Effect.runPromise(Firefox.compile(graph))
  const safari = await Effect.runPromise(Safari.compile(graph))
  expect(JSON.stringify(graph)).toBe(before)
  expect(declarations.get(chrome)?.get("mark")).toBe(command)
  expect(declarations.get(fx)?.get("mark")).toBe(menu)
  expect(declarations.get(safari)?.get("mark")).toBe(menu)
  expect(chrome.resources).toContainEqual({ id: "Example/mark", type: "Browser.Command" })
  expect(fx.resources).toContainEqual({ id: "Example/mark", type: "Browser.ContextMenu" })
  expect(chrome.manifest.permissions).toEqual(["activeTab", "scripting"])
  expect(fx.manifest.permissions).toEqual(["activeTab", "menus", "scripting", "storage"])
  expect(fx.permissions.menus).toEqual(["mark → invoke → Page/Save"])
  expect(fx.permissions.storage).toEqual(["Page/Save → use → test.write"])
  expect(safari.permissions.contextMenus).toEqual(["mark → invoke → Page/Save"])
  expect(safari.permissions.menus).toBeUndefined()
  expect(safari.manifest.permissions).toEqual(["activeTab", "contextMenus", "scripting", "storage"])
  expect(await Effect.runPromise(plan(extension))).toEqual(chrome)
  expect(await Effect.runPromise(plan(extension, "firefox"))).toEqual(fx)
  expect(await Effect.runPromise(plan(extension, "safari"))).toEqual(safari)
})

test("builds emit only the chosen content implementation, even with the same file name", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "targets-"))
  for (const { name: target } of metadata.targets) {
    const outdir = join(temp.path, target)
    const graph = await Effect.runPromise(build(extension, { target, outdir }))
    const content = readFileSync(join(outdir, "content/Page.js"), "utf8")
    const manifest = JSON.parse(readFileSync(join(outdir, "manifest.json"), "utf8"))
    expect(manifest).toEqual(graph.manifest)
    if (target === "chrome") {
      expect(content).toContain("content module loaded")
      expect(content).not.toContain("test.write")
      expect(manifest.permissions).not.toContain("storage")
    } else {
      expect(content).not.toContain("content module loaded")
      expect(content).toContain("test.write")
      expect(manifest.permissions).toContain("storage")
    }
  }
})

test("a single-target plan skips unsupported declarations before any setup or imports", async () => {
  const missing = Browser.Popup("Panel", { title: "Panel", entry: "./no-panel-here.ts" })
  const definition = Extension.at(
    Extension.make(
      "Example",
      metadata,
      Browser.whenSupported(Browser.Capability.eventPage, missing),
    ),
    import.meta.url,
  )
  const chrome = await Effect.runPromise(plan(definition))
  expect(chrome.resources).toEqual([])
  expect(chrome.omissions).toEqual([
    { capability: "eventPage", resource: "Panel", reason: "chrome does not support eventPage" },
  ])
  expect(chrome.manifest.permissions).toEqual([])
  const error = await Effect.runPromise(Effect.flip(plan(definition, "firefox")))
  expect(error.details).toMatchObject({ code: "LAPEL_ENTRY_LOAD", resource: "Panel" })
})

test("unknown capabilities do not select a fallback branch", async () => {
  const invalid = Extension.make(
    "Example",
    metadata,
    Browser.matchCapability(
      // @ts-expect-error JavaScript callers must also fail closed.
      "toString",
      { supported: command, unsupported: menu },
    ),
  )
  const error = await Effect.runPromise(Effect.flip(Extension.plan(invalid)))
  expect(error.details).toMatchObject({ code: "LAPEL_UNKNOWN_CAPABILITY", target: "chrome" })
})

test("target defaults require omission and selecting an undeclared target fails before setup", async () => {
  const defaults = Extension.make("Example", { name: "Example", version: "1" }, Effect.void)
  const graph = await Effect.runPromise(Extension.plan(defaults))
  expect(graph.targets.map(({ target }) => target)).toEqual([Chrome.Target()])
  expect(Browser.Command).toBe(Chrome.Command)
  expect(Browser.Storage).toBe(Chrome.Storage)
  for (const targets of [[], ...metadata.targets.map((target) => [target, target])]) {
    const invalid = Extension.make(
      "Example",
      { ...metadata, targets },
      Effect.die("unexpected setup"),
    )
    const error = await Effect.runPromise(Effect.flip(Extension.plan(invalid)))
    expect(error.details?.code).toBe("LAPEL_TARGET")
  }
  const firefoxOnly = Extension.make(
    "Example",
    { ...metadata, targets: [firefox] },
    Effect.die("unexpected setup"),
  )
  const error = await Effect.runPromise(Effect.flip(plan(firefoxOnly)))
  expect(error.details).toMatchObject({
    code: "LAPEL_TARGET_UNDECLARED",
    target: "chrome",
    expected: ["firefox"],
  })
  expect(Effect.runSync(Effect.flip(Safari.compile(graph))).details).toMatchObject({
    code: "LAPEL_TARGET_UNDECLARED",
    target: "safari",
    expected: ["chrome"],
  })
})

test("a Safari-only project does not implicitly declare Chrome or accept unknown targets", async () => {
  const safari = Extension.make("Example", { ...metadata, targets: [Safari.Target()] }, Effect.void)
  const graph = await Effect.runPromise(Extension.plan(safari))
  expect(graph.targets.map(({ target }) => target)).toEqual([{ name: "safari" }])
  expect((await Effect.runPromise(Effect.flip(plan(safari)))).details).toMatchObject({
    code: "LAPEL_TARGET_UNDECLARED",
    target: "chrome",
    expected: ["safari"],
  })
  for (const name of ["Safari", "toString", "__proto__", "constructor"]) {
    const invalid = Extension.make(
      "Example",
      // @ts-expect-error Unchecked JavaScript target declarations must fail before registration.
      { ...metadata, targets: [{ name }] },
      Effect.die("unexpected setup"),
    )
    const error = await Effect.runPromise(Effect.flip(Extension.plan(invalid)))
    expect(error.details?.code).toBe("LAPEL_TARGET")
  }
})

test("optional popup uses agree with the fixture target and skip unneeded permissions", async () => {
  const panel = Browser.Popup("Popup", { entry: "./unused.ts", title: "Example" })
  const copy = Browser.whenSupported(Browser.Capability.serviceWorker, Browser.Clipboard.write)
  const status = UiSchema.TaggedEnum({ Done: { result: Schema.String } })
  const commands = panel.commands(
    status,
    {
      Copy: {
        uses: { copy },
        run: ({ copy }) =>
          copy
            ? copy("fixture").pipe(
                Effect.match({
                  onSuccess: () => status.Done({ result: "copied" }),
                  onFailure: () => status.Done({ result: "failed" }),
                }),
              )
            : Effect.succeed(status.Done({ result: "omitted" })),
      },
    },
    { onDefect: () => status.Done({ result: "defect" }) },
  )
  const component = Html.component({
    name: "Optional",
    model: Schema.Struct({ result: Schema.String }),
    message: status,
  }).make({
    init: ($) => $.set({ result: "" }).run(commands.Copy.make()),
    update: { Done: ($, { result }) => $.evolve({ result }) },
    view: (h, { result }) => h.p.attrs({ role: "status" }).children(result),
  })
  const implementation = panel.implement({ commands, component })
  const entry = Extension.make(
    "Optional",
    metadata,
    Binding.discover("Popup/Copy", "popup", Binding.resolve({ copy }, "popup")),
  )
  for (const target of metadata.targets) {
    const chrome = target.name === "chrome"
    const graph = await Effect.runPromise(plan(entry, target.name))
    expect(graph.manifest.permissions).toEqual(chrome ? ["clipboardWrite"] : [])
    expect(graph.omissions).toEqual(
      chrome
        ? []
        : [
            {
              capability: "serviceWorker",
              resource: "Popup/Copy",
              field: "Copy.uses.copy",
              reason: `${target.name} does not support serviceWorker`,
            },
          ],
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { play, clipboard } = yield* BrowserTest.popup(implementation, {
            target,
            bindings: chrome ? [BrowserTest.clipboard()] : [],
          })
          yield* play.expect(HtmlLocator.role("status")).toHaveText(chrome ? "copied" : "omitted")
          expect(yield* clipboard.attempts).toBe(chrome ? 1 : 0)
        }),
      ),
    )
  }
})

test("a required binding fails with the exact target, resource and field", async () => {
  const workerOnly = Binding.define("WorkerOnly", {
    requires: "serviceWorker",
    run: () => Effect.void,
  })
  const definition = Extension.make(
    "Required",
    metadata,
    Binding.discover("Panel/Send", "popup", Binding.resolve({ send: workerOnly }, "popup")),
  )
  const error = await Effect.runPromise(Effect.flip(plan(definition, "firefox")))
  expect(error.details).toMatchObject({
    code: "LAPEL_TARGET_UNSUPPORTED",
    target: "firefox",
    capability: "serviceWorker",
    resource: "Panel/Send",
    binding: "WorkerOnly",
    field: "Send.uses.send",
  })
})
