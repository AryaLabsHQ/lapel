import { expect, test } from "bun:test"
import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"
import { Save } from "./actions.ts"

const metadata = {
  name: "Example",
  version: "1.0",
  targets: [Chrome.Target(), Firefox.Target({ id: "test@example.org" }), Safari.Target()],
}
const graph = (roots: Extension.Definition["roots"]) =>
  Effect.runPromise(Extension.plan(Extension.make("Example", metadata, roots)))

test("Safari emits a nonpersistent classic background page only when needed", async () => {
  const menu = Browser.ContextMenu("copy", { title: "Copy", contexts: ["selection"] }, Save)
  const plan = Effect.runSync(Safari.compile(await graph(menu)))
  expect(plan.manifest).toEqual({
    manifest_version: 3,
    name: "Example",
    version: "1.0",
    description: "Example",
    browser_specific_settings: { safari: { strict_min_version: "27.0" } },
    background: { scripts: ["worker.js"], persistent: false },
    action: {},
    permissions: ["activeTab", "contextMenus", "scripting", "storage"],
  })
  expect(plan.permissions.contextMenus).toEqual(["copy → invoke → Page/Save"])
  const empty = Effect.runSync(Safari.compile(await graph(Effect.void)))
  expect(empty.manifest).not.toHaveProperty("background")
  expect(empty.manifest).not.toHaveProperty("action")
  expect(empty.manifest.permissions).toEqual([])
})

test("only Safari substitutes the extension name for a missing or blank description", async () => {
  for (const [description, expected] of [
    [undefined, "Example"],
    ["", "Example"],
    ["  ", "Example"],
    ["  Custom description  ", "  Custom description  "],
  ] as const) {
    const options = { ...metadata, ...(description !== undefined && { description }) }
    const source = await Effect.runPromise(
      Extension.plan(Extension.make("Example", options, Effect.void)),
    )
    const safari = Effect.runSync(Safari.compile(source))
    expect(safari.manifest.description).toBe(expected)
    expect(safari.metadata.description).toBe(description)
    for (const compile of [Chrome.compile, Firefox.compile]) {
      expect(Effect.runSync(compile(source)).manifest.description).toBe(description)
    }
  }
})

test("Safari validates its effective Mac shortcut without changing other targets", async () => {
  const shortcut = { default: "MediaStop", mac: "Command+Shift+M" }
  const source = await graph(
    Browser.Command(
      "copy",
      {
        description: "Copy",
        shortcut,
        shortcutOverrides: { safari: { mac: "MacCtrl+Alt+Y" } },
      },
      Save,
    ),
  )
  expect(Effect.runSync(Safari.compile(source)).manifest.commands?.copy?.suggested_key).toEqual({
    default: "MediaStop",
    mac: "MacCtrl+Alt+Y",
  })
  for (const compile of [Chrome.compile, Firefox.compile]) {
    expect(Effect.runSync(compile(source)).manifest.commands?.copy?.suggested_key).toEqual(shortcut)
  }
})

test("Safari allows four modified suggestions and additional unbound commands", async () => {
  const commands = ["Command+Shift+Y", "Ctrl+F12", "MacCtrl+Command+K", "Alt+m"].map((key, i) =>
    Browser.Command(`cmd${i}`, { description: "Copy", shortcut: { default: key } }, Save),
  )
  const unbound = Browser.Command("unbound", { description: "Unbound" }, Save)
  const source = await graph(Effect.all([unbound, ...commands]))
  const { manifest } = Effect.runSync(Safari.compile(source))
  expect(Object.keys(manifest.commands ?? {})).toHaveLength(5)
  expect(manifest.commands?.unbound).toEqual({ description: "Unbound" })
  const fifth = Browser.Command(
    "extra",
    { description: "Extra", shortcut: { default: "Alt+U" } },
    Save,
  )
  const invalid = await graph(Effect.all([...commands, fifth]))
  const error = Effect.runSync(Effect.flip(Safari.compile(invalid)))
  expect(error.message).toContain("four suggested shortcuts")
  expect(error.details).toMatchObject({ target: "safari", resource: "extra", field: "shortcut" })
})

test("Safari reports unsupported keys and ChromeOS suggestions against the right command", async () => {
  for (const shortcut of [
    { default: "MediaStop" },
    { default: "F8" },
    { default: "Alt+F13" },
    { default: "Ctrl+Command+K" },
    { default: "Ctrl+Alt+Shift+K" },
    { default: "Ctrl+K", mac: "Option+K" },
  ]) {
    const source = await graph(Browser.Command("copy", { description: "Copy", shortcut }, Save))
    const error = Effect.runSync(Effect.flip(Safari.compile(source)))
    expect(error.message).toContain(shortcut.mac ?? shortcut.default)
    expect(error.details).toMatchObject({
      code: "LAPEL_MANIFEST",
      target: "safari",
      resource: "copy",
      field: "shortcut",
    })
  }
  const shortcut = { default: "Ctrl+Y", chromeos: "Ctrl+Search+Y" }
  const source = await graph(Browser.Command("copy", { description: "Copy", shortcut }, Save))
  const error = Effect.runSync(Effect.flip(Safari.compile(source)))
  expect(error.message).toContain("Safari desktop")
  expect(error.details).toMatchObject({
    code: "LAPEL_TARGET_UNSUPPORTED",
    target: "safari",
    resource: "copy",
    capability: "chromeosShortcut",
    field: "shortcut.chromeos",
  })
})
