import { expect, test } from "bun:test"
import { Binding, Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { plan } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"
import { Bindings, discover, resolve } from "../../src/binding.ts"

const metadata = {
  name: "Example",
  version: "1",
  targets: [Chrome.Target(), Firefox.Target({ id: "example@lapel.example" }), Safari.Target()],
}

test("Safari content clipboard relies on a gesture even when a popup shares the binding", async () => {
  const shared = Binding.make("Shared", {
    uses: { write: Browser.Clipboard.write },
    run: ({ write }, text: string) => write(text),
  })
  const content = discover("Page/Copy", "content", resolve({ shared }, "content"))
  const popup = discover("Panel/Copy", "popup", resolve({ shared }, "popup"))
  const pageOnly = Extension.make("Example", metadata, content)
  const safari = await Effect.runPromise(plan(pageOnly, "safari"))
  expect(safari.manifest.permissions).toEqual([])
  expect(safari.bindings).toContainEqual({
    from: "Binding/Shared",
    operation: "use",
    to: "Clipboard/write",
    host: "content",
    field: "Copy.uses.shared.uses.write",
    requiresUserGesture: true,
  })
  for (const target of ["chrome", "firefox"] as const) {
    const graph = await Effect.runPromise(plan(pageOnly, target))
    expect(graph.manifest.permissions).toEqual(["clipboardWrite"])
    expect(graph.bindings.some((edge) => edge.requiresUserGesture)).toBe(false)
  }

  const both = Extension.make("Example", metadata, Effect.andThen(content, popup))
  const graph = await Effect.runPromise(plan(both, "safari"))
  expect(graph.manifest.permissions).toEqual(["clipboardWrite"])
  expect(graph.permissions.clipboardWrite).toEqual(["Binding/Shared → use → Clipboard/write"])
  const writes = graph.bindings.filter(({ to }) => to === "Clipboard/write")
  expect(writes).toHaveLength(2)
  expect(writes.find(({ host }) => host === "content")?.requiresUserGesture).toBe(true)
  expect(writes.find(({ host }) => host === "popup")).not.toHaveProperty("requiresUserGesture")
})

test("Safari rejects required shortcut settings and omits an optional binding at plan and run time", async () => {
  const required = discover(
    "Panel/Settings",
    "popup",
    resolve({ open: Browser.openShortcuts }, "popup"),
  )
  const error = await Effect.runPromise(
    Effect.flip(plan(Extension.make("Example", metadata, required), "safari")),
  )
  expect(error.details).toMatchObject({
    code: "LAPEL_TARGET_UNSUPPORTED",
    target: "safari",
    resource: "Panel/Settings",
    capability: "openShortcuts",
    field: "Settings.uses.open",
    binding: "Popup/openShortcuts",
  })
  expect(error.message).toContain("Browser.whenSupported")

  const setup = resolve(
    {
      open: Browser.whenSupported(Browser.Capability.openShortcuts, Browser.openShortcuts),
    },
    "popup",
  )
  const definition = Extension.make("Example", metadata, discover("Panel/Settings", "popup", setup))
  const graph = await Effect.runPromise(plan(definition, "safari"))
  expect(graph.bindings).toEqual([])
  expect(graph.omissions).toEqual([
    {
      capability: "openShortcuts",
      field: "Settings.uses.open",
      resource: "Panel/Settings",
      reason: "safari does not support openShortcuts",
    },
  ])
  const resolved = Effect.runSync(
    Effect.provideService(setup, Bindings, {
      mode: "live",
      target: "safari",
      host: "popup",
      allowed: new Set<string>(),
    }),
  )
  expect(resolved.open).toBeUndefined()
})

test("optional bindings check the execution host without omitting gesture-only operations", async () => {
  const setup = resolve(
    {
      inject: Browser.whenSupported(Browser.Capability.scripting, Browser.document),
      copy: Browser.whenSupported(Browser.Capability.clipboardWrite, Browser.Clipboard.write),
    },
    "content",
  )
  const definition = Extension.make("Example", metadata, discover("Page/Copy", "content", setup))
  for (const { name: target } of metadata.targets) {
    const graph = await Effect.runPromise(plan(definition, target))
    expect(graph.omissions).toEqual([
      {
        capability: "scripting",
        resource: "Page/Copy",
        field: "Copy.uses.inject",
        reason: `${target} does not support scripting in content`,
      },
    ])
    expect(graph.manifest.permissions).toEqual(target === "safari" ? [] : ["clipboardWrite"])
    expect(graph.bindings.map((edge) => edge.to)).toEqual(["Clipboard/write"])
    expect(graph.bindings[0]?.requiresUserGesture).toBe(target === "safari" ? true : undefined)
    const resolved = Effect.runSync(
      Effect.provideService(setup, Bindings, {
        mode: "live",
        target,
        host: "content",
        allowed: new Set(["Clipboard/write"]),
      }),
    )
    expect(resolved.inject).toBeUndefined()
    expect(resolved.copy).toBeFunction()
  }
})
