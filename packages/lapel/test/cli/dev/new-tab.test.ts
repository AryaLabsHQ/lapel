import { expect, test } from "bun:test"
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Console, Effect } from "effect"
import { dev } from "../../../src/cli/dev/index.ts"

// The only page of this extension is a new tab. It has no popup and no worker.
function project(path: string) {
  const file = (name: string, code: string) => writeFileSync(join(path, name), code)
  file(
    "extension.ts",
    `
    import { Extension } from "@lapeljs/core"
    import * as Chrome from "@lapeljs/core/chrome"
    export const NewTab = Chrome.NewTab("NewTab", {
      title: "New Tab", entry: "./new-tab.ts", styles: ["./new-tab.css"],
    })
    export default Extension.make("Notes", { name: "Notes", version: "1" }, NewTab)
  `,
  )
  file(
    "new-tab.ts",
    `
    import { Schema } from "effect"
    import { UiSchema } from "effect/ui"
    import { Html } from "effect/ui/html"
    import { NewTab } from "./extension.ts"
    const Message = UiSchema.TaggedEnum({ Done: {} })
    const Page = Html.component({ name: "NewTab", model: Schema.Struct({}), message: Message }).make({
      init: ($) => $.set({}),
      update: { Done: ($) => $.model },
      view: (h) => h.p("Notes"),
    })
    export default NewTab.implement({ component: Page, commands: NewTab.commands(Message) })
  `,
  )
  file("new-tab.css", "html { color: navy; }")
  return join(path, "extension.ts")
}

test.each([
  ["entry", "new-tab.ts", "export default ("],
  ["style", "new-tab.css", '@import "./missing.css";'],
])("dev rebuilds a new tab extension after its %s changes", async (_, name, broken) => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "newtab-"))
  const entry = project(tmp.path)
  const outdir = join(tmp.path, "dist")
  const source = join(tmp.path, name)
  const valid = readFileSync(source)
  writeFileSync(source, broken)
  const events: string[] = []
  let launched = false
  await Effect.runPromiseExit(
    dev({ entry, outdir, json: true }, async () => {
      launched = true
      throw new Error("Stop at the first successful build")
    }).pipe(
      Effect.provideService(Console.Console, {
        ...console,
        log(message) {
          const { event } = JSON.parse(String(message))
          events.push(event)
          if (event === "failed") writeFileSync(source, valid)
        },
      }),
      Effect.timeout("20 seconds"),
    ),
  )
  expect(events).toEqual(["building", "failed", "building"])
  expect(launched).toBe(true)
  expect(existsSync(join(outdir, "newtab.html"))).toBe(true)
  expect(existsSync(join(outdir, "worker.js"))).toBe(false)
})
