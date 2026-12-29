// A temporary project driven through the CLI, shared by the headless and native surface proofs.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "../../../..")
const cli = join(root, "packages/lapel/src/cli/lapel.ts")

export function workspace() {
  mkdirSync(join(root, ".lapel"), { recursive: true })
  return mkdtempDisposableSync(join(root, ".lapel", "surfaces-"))
}

export function project(parent: string, name: string, files: Record<string, string>) {
  const cwd = join(parent, name)
  mkdirSync(cwd)
  const tsconfig = JSON.stringify({ extends: "../../../tsconfig.json", include: ["*.ts"] })
  for (const [path, body] of Object.entries({ "tsconfig.json": tsconfig, ...files }))
    writeFileSync(join(cwd, path), body)
  return cwd
}

type Report = {
  readonly scenarios?: readonly {
    readonly name: string
    readonly status: string
    readonly failedStep?: string
    readonly code?: string
    readonly refusal?: { readonly operation: string; readonly reason: string }
  }[]
}

/** Each scenario's refusal, code, failed step or status, in that order of preference. */
export async function outcomes(cwd: string, id: string, target = "chrome") {
  const args = [cli, "test", "--id", id, "--layer", "browser", "--target", target, "--json"]
  const child = Bun.spawn([process.execPath, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000,
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  await child.exited
  assert.ok(stdout.startsWith("{"), `${stdout}\n${stderr}`)
  const report: Report = JSON.parse(stdout)
  assert.ok(report.scenarios, stdout)
  // The assertion shows one word per scenario. Keep the steps and failure for a run elsewhere.
  if (report.scenarios.some(({ status }) => status !== "passed")) console.log(stdout)
  return Object.fromEntries(
    report.scenarios.map(({ name, status, failedStep, code, refusal }) => [
      name,
      refusal ?? code ?? failedStep ?? status,
    ]),
  )
}

export const resources = `
  import * as Browser from "@lapeljs/core/browser"
  import * as Chrome from "@lapeljs/core/chrome"
  import { Schema } from "effect"

  export const Theme = Schema.Literals(["light", "dark"])
  export const Settings = Browser.Storage.record("Settings", { area: "sync", fields: { theme: Theme } })
  export const Notes = Browser.Storage.record("Notes", { area: "local", fields: { note: Schema.String } })
  export const Pinned = Browser.Storage("pinned", { schema: Schema.Boolean, version: 1, area: "sync" })
  export const NewTab = Chrome.NewTab("NewTab", { title: "New Tab", entry: "./new-tab.ts" })
  export const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./popup.ts" })
`

export const newTab = `
  import { Effect, Schema, Stream } from "effect"
  import { UiSchema } from "effect/ui"
  import { Html } from "effect/ui/html"
  import { NewTab, Notes, Settings, Theme } from "./resources.ts"

  const Message = UiSchema.TaggedEnum({
    Loaded: { note: Schema.String, theme: Theme },
    Followed: { theme: Theme },
    Typed: { note: Schema.String },
    Toggled: {},
    Saved: {},
    Failed: {},
  })
  const Commands = NewTab.commands(
    Message,
    {
      Load: {
        uses: { notes: Notes.read, settings: Settings.read },
        run: ({ notes, settings }) =>
          Effect.all([notes(), settings()]).pipe(
            Effect.match({
              onSuccess: ([{ note }, { theme }]) =>
                Message.Loaded({
                  note: note._tag === "Present" ? note.value : "",
                  theme: theme._tag === "Present" ? theme.value : "dark",
                }),
              onFailure: () => Message.Failed(),
            }),
          ),
      },
      SaveNote: {
        uses: { save: Notes.write },
        args: { note: Schema.String },
        mode: "queue",
        run: ({ save }, { note }) =>
          save({ note }).pipe(
            Effect.match({ onSuccess: () => Message.Saved(), onFailure: () => Message.Failed() }),
          ),
      },
      SaveTheme: {
        uses: { save: Settings.write },
        args: { theme: Theme },
        run: ({ save }, { theme }) =>
          save({ theme }).pipe(
            Effect.match({ onSuccess: () => Message.Saved(), onFailure: () => Message.Failed() }),
          ),
      },
    },
    {
      onDefect: () => Message.Failed(),
      subscriptions: {
        Follow: {
          uses: { changes: Settings.changes },
          stream: ({ changes }) =>
            changes.pipe(
              Stream.flatMap(({ theme }) =>
                theme?._tag === "Present"
                  ? Stream.succeed(Message.Followed({ theme: theme.value }))
                  : Stream.empty,
              ),
            ),
        },
      },
    },
  )
  const View = Html.component({
    name: "NewTab",
    model: Schema.Struct({ note: Schema.String, theme: Theme, status: Schema.String }),
    message: Message,
  }).make({
    init: ($) => $.set({ note: "", theme: "dark", status: "loading" }).run(Commands.Load.make()),
    update: {
      Loaded: ($, { note, theme }) => $.evolve({ note, theme, status: "ready" }),
      Followed: ($, { theme }) => $.evolve({ theme }),
      Typed: ($, { note }) => $.evolve({ note }).run(Commands.SaveNote.make({ note })),
      Toggled: ($) => {
        const theme = $.model.theme === "dark" ? "light" : "dark"
        return $.evolve({ theme }).run(Commands.SaveTheme.make({ theme }))
      },
      Saved: ($) => $.evolve({ status: "saved" }),
      Failed: ($) => $.evolve({ status: "failed" }),
    },
    view: (h, model) =>
      h.main.children(
        h.textarea
          .attr("aria-label", "Note")
          .value(model.note)
          .on("input", ({ value }) => Message.Typed({ note: value })),
        h.button.on("click", Message.Toggled()).children("Theme"),
        h.output.id("theme").children(model.theme),
        h.output.id("status").children(model.status),
      ),
    subscriptions: () => [Commands.Follow],
  })
  export default NewTab.implement({ component: View, commands: Commands })
`

export const popup = `
  import { Effect, Schema } from "effect"
  import { UiSchema } from "effect/ui"
  import { Html } from "effect/ui/html"
  import { Panel, Pinned } from "./resources.ts"

  const Message = UiSchema.TaggedEnum({ Pin: {}, Close: {}, Saved: {}, Failed: {} })
  const Commands = Panel.commands(
    Message,
    {
      Save: {
        uses: { save: Pinned.write },
        run: ({ save }) =>
          save(true).pipe(
            Effect.match({ onSuccess: () => Message.Saved(), onFailure: () => Message.Failed() }),
          ),
      },
    },
    { onDefect: () => Message.Failed() },
  )
  const View = Html.component({
    name: "Panel",
    model: Schema.Struct({ status: Schema.String }),
    message: Message,
  }).make({
    init: ($) => $.set({ status: "ready" }),
    update: {
      Pin: ($) => $.run(Commands.Save.make()),
      Close: ($) => {
        window.close()
        return $.model
      },
      Saved: ($) => $.evolve({ status: "saved" }),
      Failed: ($) => $.evolve({ status: "failed" }),
    },
    view: (h, model) =>
      h.main.children(
        h.p("First"),
        h.p("Second"),
        h.button.id("pin").on("click", Message.Pin()).children("Pin"),
        h.button.id("close").on("click", Message.Close()).children("Close"),
        h.output.id("status").children(model.status),
      ),
  })
  export default Panel.implement({ component: View, commands: Commands })
`

export const metadata = `{ name: "Scenario surfaces", version: "1" }`

/** An extension with only a new tab, driven in a shared profile and as an installed package. */
export function newTabOnly(parent: string) {
  return project(parent, "alone", {
    "resources.ts": resources,
    "new-tab.ts": newTab,
    "extension.ts": `
    import { Extension } from "@lapeljs/core"
    import { NewTab } from "./resources.ts"
    export default Extension.make("Alone", ${metadata}, NewTab)
  `,
    "lapel.tests.ts": `
    import { BrowserTest } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    import { NewTab } from "./resources.ts"

    export default [
      BrowserTest.scenario("alone", {
        target: NewTab,
        uses: { newTab: BrowserTest.NewTab },
        run: ({ newTab }) =>
          Effect.gen(function* () {
            const tab = yield* newTab.open(NewTab)
            yield* tab.expectText("#status", "ready")
            yield* tab.fill("textarea", "no worker")
            yield* tab.expectText("#status", "saved")
          }),
      }),
      BrowserTest.scenario("installed", {
        target: NewTab,
        installation: { network: "offline", origins: ["https://site.test"] },
        uses: { newTab: BrowserTest.NewTab, storage: BrowserTest.Storage },
        run: ({ newTab, storage }) =>
          Effect.gen(function* () {
            yield* storage.seed({ theme: "light" }, { area: "sync" })
            const tab = yield* newTab.open(NewTab)
            yield* tab.expectText("#theme", "light")
            yield* tab.click("button")
            yield* tab.expectText("#theme", "dark")
            yield* storage.expectAll({ theme: "dark" }, { area: "sync" })
          }),
      }),
    ]
  `,
  })
}
