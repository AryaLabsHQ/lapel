import { expect, test } from "bun:test"
import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"
import { BrowserBundles, type BundleInputs } from "../../src/build/inputs.ts"
import {
  documentId,
  preferencesId,
  preferencesReadId,
  sessionDefines,
} from "../../src/chrome/page-sessions.ts"
import * as Panel from "../panel/new-tab-resources.ts"
import { Plain } from "./durable/plain.ts"
import * as Durable from "./durable/resources.ts"

const source = (name: string) => fileURLToPath(new URL(`../../src/chrome/${name}`, import.meta.url))

/** Bytes of each page session in every script, by file name. */
async function sessions(
  roots: Extension.Definition["roots"],
  base: string,
  options: { readonly devRevision?: string } = {},
) {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "bundles-"))
  const bundles: BundleInputs[] = []
  await Effect.runPromise(
    build(
      Extension.at(
        Extension.make("Demo", { name: "Demo", version: "1" }, roots),
        new URL(base, import.meta.url).href,
      ),
      { outdir: join(temp.path, "dist"), ...options },
    ).pipe(Effect.provideService(BrowserBundles, bundles)),
  )
  return Object.fromEntries(
    bundles
      .filter(({ file }) => file.endsWith(".js"))
      .map(({ file, inputs }) => {
        const size = (name: string) => inputs[source(name)] ?? 0
        return [
          file,
          {
            documents: size("document-page.ts") + size("recovery.ts"),
            preferences: size("preferences.ts"),
            // The largest thing the engines once pulled into scripts that don't use them.
            pubSub: Object.entries(inputs).some(
              ([path, bytes]) => path.endsWith("/effect/dist/PubSub.js") && bytes > 0,
            ),
          },
        ]
      }),
  )
}

const engine = expect.toSatisfy((bytes: number) => bytes > 2500)
/** Only the declaration, or the declaration and `read`. */
const declaration = expect.toSatisfy((bytes: number) => bytes < 400)
const read = expect.toSatisfy((bytes: number) => bytes > 400 && bytes < 1200)
const startup = { documents: 0, preferences: 0, pubSub: false }
const unused = { documents: 0, preferences: declaration, pubSub: false }

test.each([{}, { devRevision: "a".repeat(64) }])(
  "each script gets only the page sessions it uses: %j",
  async (options) => {
    const { NewTab, Popup, Background, Badge, Probe } = Durable
    const roots = Effect.all([NewTab, Popup, Background, Badge, Probe])
    expect(await sessions(roots, "./durable/extension.ts", options)).toEqual({
      "newtab-startup.js": startup,
      "newtab.js": { ...unused, documents: engine },
      "popup-startup.js": startup,
      "popup.js": { ...unused, preferences: engine },
      "worker.js": { ...unused, preferences: read },
      "content/Badge.js": { ...unused, preferences: read },
      "content/Probe.js": unused,
    })
  },
)

test("an extension without documents or preferences carries neither", async () => {
  const { NewTab, Panel: Popup, Background } = Panel
  const roots = Effect.all([NewTab, Popup, Background, Plain])
  expect(await sessions(roots, "../panel/new-tab-resources.ts")).toEqual({
    "newtab.js": unused,
    "popup.js": unused,
    "worker.js": unused,
    "content/Plain.js": unused,
  })
})

const defines = (...bindings: string[]) => {
  const all = sessionDefines(bindings)
  return [all["globalThis.__LAPEL_DOCUMENTS__"], all["globalThis.__LAPEL_PREFERENCES__"]]
}

test("only a real session's own ID keeps its engine", () => {
  const record = "StorageRecord/preferences"
  const [edit, read] = [preferencesId(record), preferencesReadId(record)]
  expect(defines(edit)).toEqual(["false", "true"])
  expect(defines(read)).toEqual(["false", '"read"'])
  expect(defines(read, edit)).toEqual(["false", "true"])
  expect(defines(documentId("StorageRecord/document/preferences"))).toEqual(["true", "false"])
  expect(
    defines(
      record,
      `${record}/read`,
      `${record}/write`,
      "StorageRecord/document/changes",
      "Storage/document",
      "Storage/preferences",
      "Storage-document/Notes/note",
      "Notes/preferences",
      "Notes/preferences/read",
      "document/preferences/read",
    ),
  ).toEqual(["false", "false"])
})

test.each([
  ["__LAPEL_DOCUMENTS__", "false", "newTab", "new-tab.ts"],
  ["__LAPEL_PREFERENCES__", "false", "popup", "popup.ts"],
  ["__LAPEL_PREFERENCES__", '"read"', "popup", "popup.ts"],
])(
  "a script built with %s as %s refuses to start a session it lacks",
  (name, value, open, page) => {
    const { stdout } = Bun.spawnSync({
      cmd: [
        process.execPath,
        "-e",
        `globalThis.${name} = ${value}
      const BrowserTest = await import("@lapeljs/core/browser/testing")
      const { Effect } = await import("effect")
      const { Saved, SettingsStore } = await import("./durable/resources.ts")
      const { default: page } = await import("./durable/${page}")
      const store = "${open}" === "popup" ? SettingsStore : Saved
      const bindings = [BrowserTest.storageRecord(store)]
      try {
        await Effect.runPromise(Effect.scoped(BrowserTest.${open}(page, { bindings })))
        console.log("opened")
      } catch (error) {
        console.log(String(error))
      }`,
      ],
      cwd: import.meta.dir,
    })
    expect(stdout.toString()).toContain("built without the storage session it uses")
  },
)
