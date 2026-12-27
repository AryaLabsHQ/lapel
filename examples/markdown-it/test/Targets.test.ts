import { expect, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"
import definition from "../extension.ts"

const project = Extension.at(definition, import.meta.resolve("../extension.ts"))
const root = join(import.meta.dir, "..")
const publicDir = join(root, "public")

test("all targets share the same copy, selection and picker routes before compilation", async () => {
  const graph = await Effect.runPromise(Extension.plan(project))
  expect(graph.targets.map(({ target }) => target.name).sort()).toEqual([
    "chrome",
    "firefox",
    "safari",
  ])
  for (const view of graph.targets) {
    expect(view).not.toHaveProperty("manifest")
    expect(view.omissions).toMatchObject(
      view.target.name === "safari"
        ? [
            {
              capability: "openShortcuts",
              resource: "Panel/OpenShortcuts",
              field: "OpenShortcuts.uses.open",
            },
          ]
        : [],
    )
    expect(view.commands).toMatchObject([{ name: "copy-as-markdown", action: "Page/CopyPage" }])
    expect(view.menus).toMatchObject([
      { contexts: ["page", "frame"], action: "Page/CopyPage" },
      { contexts: ["selection"], action: "Page/CopySelection" },
    ])
    expect(view.popup?.commands?.map(({ id }) => id).sort()).toEqual([
      "Panel/CopyPage",
      "Panel/OpenShortcuts",
      "Panel/Recopy",
      "Panel/Restore",
      "Panel/StartPicker",
    ])
    expect(view.scripts).toMatchObject([
      {
        id: "Page",
        actions: [
          { id: "Page/CopyPage", remote: true },
          { id: "Page/CopySelection", remote: true },
          { id: "Page/ReadPage", remote: true },
          { id: "Page/StartPicker", remote: true },
        ],
      },
    ])
  }
  const chrome = await Effect.runPromise(Chrome.compile(graph))
  const firefox = await Effect.runPromise(Firefox.compile(graph))
  const safari = await Effect.runPromise(Safari.compile(graph))
  expect(chrome.bindings).toEqual(firefox.bindings)
  expect(safari.bindings).toEqual(
    chrome.bindings
      .filter(({ to }) => to !== "Popup/openShortcuts")
      .map((edge) =>
        edge.host === "content" && edge.to === "Clipboard/write"
          ? { ...edge, requiresUserGesture: true }
          : edge,
      ),
  )
  expect(safari.manifest.permissions).toEqual(chrome.manifest.permissions)
  expect(chrome.manifest.permissions).toEqual([
    "activeTab",
    "clipboardWrite",
    "contextMenus",
    "scripting",
    "storage",
  ])
  expect(firefox.manifest.permissions).toEqual([
    "activeTab",
    "clipboardWrite",
    "menus",
    "scripting",
    "storage",
  ])
})

for (const target of ["chrome", "firefox", "safari"] as const) {
  test(`Markdown It packages the ${target} background script, popup, isolated script and icons`, async () => {
    using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-markdown-"))
    const outdir = join(temp.path, "dist")
    const { manifest } = await Effect.runPromise(
      build(project, { target, publicDir, outdir, package: true }),
    )
    const read = (file: string) => readFileSync(join(outdir, file), "utf8")
    expect(JSON.parse(read("manifest.json"))).toEqual(manifest)
    expect(manifest).toMatchObject({
      manifest_version: 3,
      action: { default_popup: "popup.html", default_title: "Markdown It" },
    })
    expect(manifest.commands?.["copy-as-markdown"]?.suggested_key).toEqual({
      default: "Ctrl+Shift+Y",
      mac: "Command+Shift+M",
      ...(target === "firefox" && { linux: "Alt+Shift+Y" }),
    })
    expect(manifest).not.toHaveProperty("host_permissions")
    expect(manifest).not.toHaveProperty("content_scripts")
    for (const size of [16, 32, 48, 128]) {
      const path = `icon-${size}.png`
      expect(manifest.icons?.[size]).toBe(path)
      expect(readFileSync(join(outdir, path))).toEqual(readFileSync(join(publicDir, path)))
    }
    const html = read("popup.html")
    expect(html).toContain('href="popup.css"')
    expect(html).toContain('src="popup.js"')
    expect(read("popup.css")).not.toBeEmpty()
    const popup = read("popup.js")
    if (target === "chrome") {
      expect(manifest.background).toEqual({ service_worker: "worker.js", type: "module" })
      expect(manifest).toMatchObject({ minimum_chrome_version: "106" })
      expect(manifest).not.toHaveProperty("browser_specific_settings")
      expect(popup).toContain("chrome://extensions/shortcuts")
      expect(popup).not.toContain("openShortcutSettings")
    } else if (target === "firefox") {
      expect(manifest.background).toEqual({ scripts: ["worker.js"] })
      expect(manifest).toMatchObject({
        browser_specific_settings: {
          gecko: {
            id: "markdown-it@lapel.example",
            strict_min_version: "153.0",
            data_collection_permissions: { required: ["none"] },
          },
        },
      })
      expect(manifest).not.toHaveProperty("minimum_chrome_version")
      expect(popup).toContain("openShortcutSettings")
      expect(popup).not.toContain("chrome://extensions/shortcuts")
    } else {
      expect(manifest.background).toEqual({ scripts: ["worker.js"], persistent: false })
      expect(manifest.browser_specific_settings).toEqual({ safari: { strict_min_version: "27.0" } })
      expect(manifest).not.toHaveProperty("minimum_chrome_version")
      expect(popup).not.toContain("openShortcutSettings")
      expect(popup).not.toContain("chrome://extensions/shortcuts")
    }
    for (const script of [read("worker.js"), popup, read("content/Page.js")]) {
      expect(script).not.toBeEmpty()
      expect(script).not.toContain(root)
      expect(script).not.toContain(target === "chrome" ? "browser." : "chrome.")
      expect(script).not.toContain("__LAPEL_DEV_REVISION__")
      expect(script).not.toContain("__LAPEL_TRACE__")
      expect(script).not.toContain("Lapel.declaredTargets")
      expect(script).not.toContain("file://")
      expect(script).not.toContain("Bun.")
    }
  })
}
