import { expect, test } from "bun:test"
import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"
import * as Binding from "../../src/binding.ts"
import { Save } from "./actions.ts"

const id = "test@example.org"
const both = [Chrome.Target(), Firefox.Target({ id })]
const graph = (roots: Extension.Definition["roots"], targets: readonly Extension.Target[] = both) =>
  Effect.runPromise(
    Extension.plan(Extension.make("Example", { name: "Example", version: "1.0", targets }, roots)),
  )

test("each browser gets its own background and menu permissions", async () => {
  const menu = Browser.ContextMenu("copy", { title: "Copy", contexts: ["selection"] }, Save)
  const source = await graph(menu)
  const firefox = Effect.runSync(Firefox.compile(source))
  expect(firefox.manifest).toEqual({
    manifest_version: 3,
    name: "Example",
    version: "1.0",
    background: { scripts: ["worker.js"] },
    browser_specific_settings: { gecko: { id, strict_min_version: "153.0" } },
    action: {},
    permissions: ["activeTab", "menus", "scripting", "storage"],
  })
  expect(firefox.permissions.menus).toEqual(["copy → invoke → Page/Save"])
  expect(firefox.permissions.contextMenus).toBeUndefined()
  const chrome = Effect.runSync(Chrome.compile(source))
  expect(chrome.manifest).toEqual({
    manifest_version: 3,
    minimum_chrome_version: "106",
    name: "Example",
    version: "1.0",
    background: { service_worker: "worker.js", type: "module" },
    action: {},
    permissions: ["activeTab", "contextMenus", "scripting", "storage"],
  })
})

test("Firefox accepts explicit data disclosures and never infers consent from permissions", async () => {
  const guid = "{daf44bf7-a45e-4450-979c-91cf07434c3d}"
  for (const dataCollection of [
    { required: ["none"] },
    { required: ["websiteContent"], optional: ["technicalAndInteraction", "searchTerms"] },
  ] as const) {
    const source = await graph(Effect.void, [Firefox.Target({ id: guid, dataCollection })])
    const { manifest } = Effect.runSync(Firefox.compile(source))
    expect(manifest.browser_specific_settings).toEqual({
      gecko: {
        id: guid,
        strict_min_version: "153.0",
        data_collection_permissions: dataCollection,
      },
    })
    expect(manifest.background).toBeUndefined()
    expect(manifest.permissions).toEqual([])
  }
})

test("Firefox rejects malformed add-on IDs and contradictory data disclosures before packaging", async () => {
  for (const invalid of [
    "",
    "missing-at",
    "space here@example.org",
    "a@b@c",
    `${"a".repeat(80)}@b`,
    "{1234}",
  ]) {
    const source = await graph(Effect.void, [Firefox.Target({ id: invalid })])
    const error = Effect.runSync(Effect.flip(Firefox.compile(source)))
    expect(error.details).toMatchObject({
      code: "LAPEL_FIREFOX_ID",
      target: "firefox",
      field: "id",
    })
  }
  for (const dataCollection of [
    { required: [] },
    { required: new Array<string>(1) },
    { required: ["none", "websiteContent"] },
    { required: ["technicalAndInteraction"] },
    { required: ["none"], optional: ["none"] },
    { required: ["searchTerms"], optional: ["searchTerms"] },
    { required: ["none"], optional: ["unknown"] },
    { required: ["none"], optionals: ["websiteContent"] },
  ]) {
    // Unchecked extension.ts inputs must fail with a planning error.
    // @ts-expect-error deliberately malformed categories
    const source = await graph(Effect.void, [Firefox.Target({ id, dataCollection })])
    const error = Effect.runSync(Effect.flip(Firefox.compile(source)))
    expect(error.details).toMatchObject({
      code: "LAPEL_FIREFOX_DATA_COLLECTION",
      target: "firefox",
      field: "dataCollection",
    })
  }
})

test("Firefox desktop fails explicitly on ChromeOS shortcuts, while Chrome retains them", async () => {
  const shortcut = { default: "Ctrl+Shift+U", chromeos: "Ctrl+Search+Y" }
  const source = await graph(Browser.Command("copy", { description: "Copy", shortcut }, Save))
  expect(Effect.runSync(Chrome.compile(source)).manifest.commands?.copy?.suggested_key).toEqual(
    shortcut,
  )
  expect(Effect.runSync(Effect.flip(Firefox.compile(source))).details).toMatchObject({
    code: "LAPEL_TARGET_UNSUPPORTED",
    target: "firefox",
    capability: "chromeosShortcut",
    field: "shortcut.chromeos",
    resource: "copy",
  })
})

test("Firefox accepts function keys and more than four suggested shortcuts", async () => {
  const accepted = [
    "F1",
    "F12",
    "Ctrl+Alt+K",
    "Alt+Shift+X",
    "MediaStop",
    "Shift+F5",
    "Shift+Ctrl+Y",
    "Command+MacCtrl+K",
  ]
  const commands = accepted.map((key, i) =>
    Browser.Command(`cmd${i}`, { description: "Copy", shortcut: { default: key } }, Save),
  )
  const source = await graph(Effect.all(commands))
  expect(Object.keys(Effect.runSync(Firefox.compile(source)).manifest.commands ?? {})).toHaveLength(
    accepted.length,
  )
  expect(Effect.runSync(Effect.flip(Chrome.compile(source))).message).toContain(
    "Invalid default shortcut",
  )
  for (const key of [
    "F13",
    "Shift+T",
    "Ctrl+Shift+Alt+Z",
    "Ctrl+Ctrl+J",
    "Ctrl+Command+K",
    "Command+Ctrl+K",
    "Shift+Shift+F5",
    "Ctrl+MediaStop",
  ]) {
    const invalid = await graph(
      Browser.Command("copy", { description: "Copy", shortcut: { default: key } }, Save),
    )
    expect(Effect.runSync(Effect.flip(Firefox.compile(invalid))).details).toMatchObject({
      code: "LAPEL_MANIFEST",
      field: "shortcut",
      target: "firefox",
      resource: "copy",
    })
  }
})

test("browser shortcut overrides replace individual OS keys before validation", async () => {
  const shortcut = { default: "Ctrl+Shift+Y", mac: "Command+Shift+M" }
  const source = await graph(
    Browser.Command(
      "copy",
      {
        description: "Copy",
        shortcut,
        shortcutOverrides: { firefox: { linux: "Alt+Shift+Y" } },
      },
      Save,
    ),
  )
  const firefox = Effect.runSync(Firefox.compile(source))
  expect(firefox.manifest.commands?.copy?.suggested_key).toEqual({
    ...shortcut,
    linux: "Alt+Shift+Y",
  })
  expect(Effect.runSync(Chrome.compile(source)).manifest.commands?.copy?.suggested_key).toEqual(
    shortcut,
  )
  const invalid = await graph(
    Browser.Command(
      "bad",
      {
        description: "Invalid",
        shortcut,
        shortcutOverrides: { firefox: { linux: "Shift+Y" } },
      },
      Save,
    ),
  )
  expect(Effect.runSync(Effect.flip(Firefox.compile(invalid))).message).toContain(
    "Invalid linux shortcut",
  )
  expect(Effect.runSync(Chrome.compile(invalid)).manifest.commands?.bad?.suggested_key).toEqual(
    shortcut,
  )
})

test("browser shortcut overrides require a base shortcut and known targets", async () => {
  const missing = await graph(
    Browser.Command(
      "copy",
      {
        description: "Copy",
        shortcutOverrides: { firefox: { linux: "Alt+Shift+Y" } },
      },
      Save,
    ),
  )
  expect(Effect.runSync(Effect.flip(Firefox.compile(missing))).details?.field).toBe(
    "shortcut.default",
  )
  const unknown = await graph(
    Browser.Command(
      "copy",
      {
        description: "Copy",
        shortcut: { default: "Ctrl+Y" },
        // @ts-expect-error misspelled target from unchecked extension code
        shortcutOverrides: { firefx: { linux: "Alt+Shift+Y" } },
      },
      Save,
    ),
  )
  expect(Effect.runSync(Effect.flip(Chrome.compile(unknown))).details?.field).toBe(
    "shortcutOverrides",
  )
})

test("supported permissions cannot be charged from an incompatible host", async () => {
  const root = Binding.link("Article/Copy", "use", "unsafe.inject", ["scripting"], {
    host: "content",
    field: "uses.inject",
  })
  for (const target of both) {
    const definition = Extension.make(
      "Example",
      { name: "Example", version: "1", targets: [target] },
      root,
    )
    const error = await Effect.runPromise(Effect.flip(Extension.plan(definition)))
    expect(error.details).toMatchObject({
      code: "LAPEL_TARGET_UNSUPPORTED",
      target: target.name,
      resource: "Article/Copy",
      binding: "unsafe.inject",
      capability: "scripting",
      field: "uses.inject",
    })
  }
})

test("compiler rejects undeclared targets and unknown or non-permission requirements", async () => {
  const source = await graph(Effect.void, [Chrome.Target()])
  expect(Effect.runSync(Effect.flip(Firefox.compile(source))).details).toMatchObject({
    code: "LAPEL_TARGET_UNDECLARED",
    target: "firefox",
    expected: ["chrome"],
  })
  for (const requirement of ["tabs", "<all_urls>", "serviceWorker", "toString", "__proto__"]) {
    const targets = source.targets.map((view) => ({
      ...view,
      permissions: { [requirement]: ["unexpected"] },
    }))
    expect(
      Effect.runSync(Effect.flip(Chrome.compile({ ...source, targets }))).details,
    ).toMatchObject({
      code: "LAPEL_TARGET_UNSUPPORTED",
      target: "chrome",
      capability: requirement,
      field: "permissions",
    })
  }
})

const authored = (author: { readonly email: string }) =>
  Effect.runPromise(
    Extension.plan(
      Extension.make(
        "Example",
        { name: "Example", version: "1", author, targets: [...both, Safari.Target()] },
        Effect.void,
      ),
    ),
  )

test("Chrome reads the author as an object and other browsers as text", async () => {
  const email = "author@example.org"
  const source = await authored({ email })
  expect(Effect.runSync(Chrome.compile(source)).manifest.author).toEqual({ email })
  expect(Effect.runSync(Firefox.compile(source)).manifest.author).toBe(email)
  expect(Effect.runSync(Safari.compile(source)).manifest.author).toBe(email)
})

test("an author without a usable email address fails on every target", async () => {
  for (const author of [
    { email: "" },
    { email: "author" },
    { email: "author@" },
    { email: "@example.org" },
    { email: "an author@example.org" },
    { email: "a@b@example.org" },
    {} as { email: string },
    "author@example.org" as unknown as { email: string },
  ]) {
    const source = await authored(author)
    for (const compile of [Chrome.compile, Firefox.compile, Safari.compile]) {
      expect(Effect.runSync(Effect.flip(compile(source))).details).toMatchObject({
        code: "LAPEL_MANIFEST",
        field: "author",
      })
    }
  }
})
