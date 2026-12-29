import assert from "node:assert/strict"
import { join } from "node:path"
import { metadata, project, resources, workspace } from "./browser-surfaces-project.ts"

// One small extension under three catalogs, each verified by the CLI in its own browser.
// On the host this drives headless Chrome. In the native containers it also reads the
// clipboard, and runs Firefox: `bun run test:firefox bun packages/lapel/test/cli/command-proof.browser.ts`.
const native = process.platform === "linux"
const target = process.env.LAPEL_FIREFOX_NATIVE === "1" ? "firefox" : "chrome"
const chrome = target === "chrome"
const cli = join(import.meta.dir, "../../src/cli/lapel.ts")

const files = {
  // The workspace excludes its own temporary projects.
  "tsconfig.json": JSON.stringify({
    extends: "../../../tsconfig.json",
    include: ["*.ts"],
    exclude: [],
  }),
  "resources.ts": `
    import { Action } from "@lapeljs/core"
    ${resources}
    export const Page = Browser.ContentScript("Page", {
      entry: "./page.ts",
      injection: "on-demand",
      world: "isolated",
      actions: { Mark: Action.make({}) },
    })
    // Firefox offers its shortcut settings only to an extension with a shortcut.
    export const Shortcut = Browser.Command(
      "mark",
      { description: "Mark the page", shortcut: { default: "Alt+Shift+Y" } },
      Page.Mark,
    )
  `,
  "page.ts": `
    import { Effect } from "effect"
    import { Page } from "./resources.ts"
    export default Page.implement({
      Mark: { uses: {}, run: () => Effect.sync(() => void (document.body.dataset.marked = "")) },
    })
  `,
  "popup.ts": `
    import * as Browser from "@lapeljs/core/browser"
    import { Effect, Schema } from "effect"
    import { UiSchema } from "effect/ui"
    import { Html } from "effect/ui/html"
    import { Page, Panel, Pinned } from "./resources.ts"

    const Message = UiSchema.TaggedEnum({
      Clicked: { name: Schema.Literals(["Save", "Idle", "Copy", "Mark", "Shortcuts"]) },
      Loaded: {},
      Done: { status: Schema.String },
    })
    const done = { onSuccess: () => Message.Done({ status: "done" }), onFailure: () => Message.Done({ status: "failed" }) }
    export const Commands = Panel.commands(
      Message,
      {
        Load: { automatic: true, uses: {}, run: () => Effect.succeed(Message.Loaded()) },
        Save: { uses: { save: Pinned.write }, run: ({ save }) => save(true).pipe(Effect.match(done)) },
        Idle: { uses: {}, run: () => Effect.succeed(Message.Done({ status: "loaded" })) },
        Copy: {
          uses: { write: Browser.Clipboard.write },
          run: ({ write }) => write("copied").pipe(Effect.match(done)),
        },
        Mark: {
          uses: { mark: Page.Mark, close: Browser.closePopup },
          run: ({ mark, close }) =>
            mark().pipe(Effect.andThen(() => close()), Effect.match(done)),
        },
        Shortcuts: {
          uses: { open: Browser.openShortcuts },
          run: ({ open }) => open().pipe(Effect.match(done)),
        },
      },
      { onDefect: () => Message.Done({ status: "defect" }) },
    )
    const View = Html.component({
      name: "Panel",
      model: Schema.Struct({ status: Schema.String }),
      message: Message,
    }).make({
      init: ($) => $.set({ status: "loading" }).run(Commands.Load.make()),
      update: {
        Clicked: ($, { name }) => $.run(Commands[name].make()),
        Loaded: ($) => $.evolve({ status: "loaded" }),
        Done: ($, { status }) => $.evolve({ status }),
      },
      view: (h, model) =>
        h.main.children(
          ...(["Save", "Idle", "Copy", "Mark", "Shortcuts"] as const).map((name) =>
            h.button.id(name).on("click", Message.Clicked({ name })).children(name),
          ),
          h.output.id("status").children(model.status),
        ),
    })
    export default Panel.implement({ component: View, commands: Commands })
  `,
  "new-tab.ts": `
    import { Effect, Schema } from "effect"
    import { UiSchema } from "effect/ui"
    import { Html } from "effect/ui/html"
    import { NewTab, Pinned } from "./resources.ts"

    const Message = UiSchema.TaggedEnum({ Clicked: {}, Saved: {}, Failed: {} })
    export const TabCommands = NewTab.commands(
      Message,
      {
        Pin: {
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
      name: "NewTab",
      model: Schema.Struct({ status: Schema.String }),
      message: Message,
    }).make({
      init: ($) => $.set({ status: "ready" }),
      update: {
        Clicked: ($) => $.run(TabCommands.Pin.make()),
        Saved: ($) => $.evolve({ status: "saved" }),
        Failed: ($) => $.evolve({ status: "failed" }),
      },
      view: (h, model) =>
        h.main.children(
          h.button.on("click", Message.Clicked()).children("Pin"),
          h.output.id("status").children(model.status),
        ),
    })
    export default NewTab.implement({ component: View, commands: TabCommands })
  `,
  "extension.ts": chrome
    ? `
    import { Extension } from "@lapeljs/core"
    import { Effect } from "effect"
    import { NewTab, Panel } from "./resources.ts"
    export default Extension.make("Proof", ${metadata}, Effect.all([NewTab, Panel]))
  `
    : `
    import { Extension } from "@lapeljs/core"
    import * as Firefox from "@lapeljs/core/firefox"
    import { Effect } from "effect"
    import { Panel, Shortcut } from "./resources.ts"
    const targets = [
      Firefox.Target({ id: "proof@lapel.example", dataCollection: { required: ["none"] } }),
    ] as const
    export default Extension.make("Proof", { name: "Command proof", version: "1", targets }, Effect.all([Panel, Shortcut]))
  `,
}

// A popup that shows nothing until its settings arrive, and one that saves them.
const settings = {
  "tsconfig.json": files["tsconfig.json"],
  "resources.ts": resources,
  "extension.ts": files["extension.ts"].replaceAll(/NewTab, |, Shortcut/g, ""),
  "popup.ts": `
    import { Effect, Schema, Stream } from "effect"
    import { UiSchema } from "effect/ui"
    import { Html } from "effect/ui/html"
    import { Panel, Settings, Theme } from "./resources.ts"

    const Message = UiSchema.TaggedEnum({ Followed: { theme: Theme }, Picked: { theme: Theme }, Saved: {}, Failed: {} })
    export const Commands = Panel.commands(
      Message,
      {
        SaveSettings: {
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
          FollowSettings: {
            uses: { read: Settings.read, changes: Settings.changes },
            stream: ({ read, changes }) =>
              Stream.merge(changes, Stream.fromEffect(read().pipe(Effect.orDie))).pipe(
                Stream.map(({ theme }) =>
                  Message.Followed({ theme: theme?._tag === "Present" ? theme.value : "light" }),
                ),
              ),
          },
        },
      },
    )
    const View = Html.component({
      name: "Panel",
      model: Schema.Struct({ theme: Schema.NullOr(Theme), error: Schema.Boolean }),
      message: Message,
    }).make({
      init: ($) => $.set({ theme: null, error: false }),
      update: {
        Followed: ($, { theme }) => $.evolve({ theme }),
        Picked: ($, { theme }) => $.evolve({ theme }).run(Commands.SaveSettings.make({ theme })),
        Saved: ($) => $.evolve({ error: false }),
        Failed: ($) => $.evolve({ error: true }),
      },
      view: (h, model) =>
        h.main.children(
          ...(model.theme === null
            ? []
            : (["light", "dark"] as const).map((theme) =>
                h.button
                  .id(theme)
                  .attr("aria-pressed", model.theme === theme ? "true" : "false")
                  .on("click", Message.Picked({ theme }))
                  .children(theme),
              )),
          h.output.id("error").children(model.error ? "not saved" : "ok"),
        ),
      subscriptions: () => [Commands.FollowSettings],
    })
    export default Panel.implement({ component: View, commands: Commands })
  `,
}

const pressed = '[aria-pressed="true"]'
const open = `
            yield* page.open({ html: "<p>Page</p>" })
            yield* storage.seed({ theme: "dark" }, { area: "sync" })
            yield* popup.open(Panel)`
// Chrome closes the popup in the click's own task. In Firefox closing is the next step.
const leave = chrome
  ? 'yield* popup.click("#light", { command: Commands.SaveSettings, close: true })'
  : 'yield* popup.click("#light", { command: Commands.SaveSettings })\n            yield* popup.close()'

const settingsCatalog = (body: string) => `
    import { BrowserTest as T } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    import { Commands } from "./popup.ts"
    import { Panel } from "./resources.ts"

    export default [
      T.scenario("settings", {
        target: Panel,
        covers: [Commands.FollowSettings, Commands.SaveSettings],
        uses: { page: T.Page, popup: T.Popup, storage: T.Storage },
        run: ({ page, popup, storage }) =>
          Effect.scoped(Effect.gen(function* () {${open}${body}
          })),
      }),
    ]
  `
const settingsCatalogs = {
  saved: `
            yield* popup.expectText('${pressed}', "dark")`,
  unchecked: `
            yield* storage.expectAll({ theme: "dark" }, { area: "sync" })`,
  complete: `
            yield* popup.expectText('${pressed}', "dark")
            yield* storage.seed({ theme: "light" }, { area: "sync" })
            yield* popup.expectText('${pressed}', "light")
            yield* storage.seed({ theme: "dark" }, { area: "sync" })
            yield* popup.expectText('${pressed}', "dark")
            ${leave}
            yield* storage.expectAll({ theme: "light" }, { area: "sync" })${
              chrome
                ? `
            yield* popup.open(Panel)
            const refusal = yield* popup.refuseWrites({ area: "sync" })
            yield* popup.click("#dark", { command: Commands.SaveSettings })
            yield* refusal.expectInjected()
            yield* popup.expectText("#error", "not saved")`
                : ""
            }`,
}

type Catalog = "unnamed" | "named" | "idle"

function catalog(kind: Catalog) {
  const name = (command: string) => (kind === "unnamed" ? "" : `, { command: ${command} }`)
  // The idle catalog names each command on a button that runs another one, which does nothing.
  const click = (command: string) =>
    `popup.click("#${kind === "idle" ? "Idle" : command}"${name(`Commands.${command}`)})`
  const wrong = kind === "idle"
  const uses = `{ page: T.Page, popup: T.Popup, storage: T.Storage${native ? ", clipboard: T.Clipboard" : ""} }`
  return `
    import { BrowserTest as T } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    ${chrome ? 'import { TabCommands } from "./new-tab.ts"' : ""}
    import { Commands } from "./popup.ts"
    import { ${chrome ? "NewTab, " : ""}Panel${wrong ? "" : ", Pinned"}${chrome ? "" : ", Shortcut"} } from "./resources.ts"

    const html = "<p>Fixture</p>"
    const marked = "body[data-marked]"
    export default [
      T.scenario("save", {
        target: Panel,
        covers: [Commands.Save, Commands.Load],
        uses: ${uses},
        run: ({ page, popup, storage }) =>
          Effect.gen(function* () {
            yield* page.open({ html })
            yield* popup.open(Panel)
            ${kind === "named" ? 'yield* popup.expectText("#status", "loaded")' : 'yield* storage.expectAbsent("pinned", { area: "sync" })'}
            yield* ${click("Save")}
            ${wrong ? 'yield* storage.expectAbsent("pinned", { area: "sync" })' : "yield* storage.expect(Pinned, true)"}
            yield* popup.close()
          }),
      }),
      T.scenario("mark", {
        target: Panel,
        covers: [Commands.Mark],
        uses: ${uses},
        run: ({ page, popup }) =>
          Effect.gen(function* () {
            const doc = yield* page.open({ html })
            yield* popup.open(Panel)
            // Looking at the page leaves the popup open for the click that follows.
            yield* doc.expectAbsent(marked)
            yield* ${click("Mark")}
            yield* doc.${wrong ? "expectAbsent" : "expectAttached"}(marked)
            yield* popup.close()
          }),
      }),
      ${["first", "again"]
        .map(
          (repeat) => `T.scenario("shortcuts-${repeat}", {
        target: Panel,
        covers: [Commands.Shortcuts],
        uses: ${uses},
        run: ({ page, popup }) =>
          Effect.gen(function* () {
            const doc = yield* page.open({ html })
            yield* doc.expectAttached("p")
            yield* popup.open(Panel)
            ${
              kind === "named"
                ? 'yield* popup.click("#Shortcuts", { command: Commands.Shortcuts })\n            yield* popup.expectShortcutSettings()'
                : `yield* ${click("Shortcuts")}\n            yield* doc.expectAttached("p")`
            }
            yield* popup.close()
          }),
      }),`,
        )
        .join("\n      ")}
      ${
        native
          ? `T.scenario("copy", {
        target: Panel,
        covers: [Commands.Copy],
        uses: ${uses},
        run: ({ page, popup, clipboard }) =>
          Effect.gen(function* () {
            yield* page.open({ html })
            yield* popup.open(Panel)
            ${wrong ? 'yield* popup.click("#Copy")\n            yield* clipboard.expectText("copied")' : ""}
            yield* ${click("Copy")}
            yield* clipboard.expectText("copied")
            yield* popup.close()
          }),
      }),`
          : ""
      }
      ${
        chrome
          ? `T.scenario("tab", {
        target: NewTab,
        covers: [TabCommands.Pin],
        uses: { newTab: T.NewTab },
        run: ({ newTab }) =>
          Effect.gen(function* () {
            const tab = yield* newTab.open(NewTab)
            yield* tab.expectText("#status", "ready")
            yield* tab.click("${wrong ? "#status" : "button"}"${name("TabCommands.Pin")})
            yield* tab.expectText("#status", "${wrong ? "ready" : "saved"}")
          }),
      }),`
          : `T.scenario("shortcut", {
        target: Shortcut,
        uses: { page: T.Page, keyboard: T.Keyboard },
        run: ({ page, keyboard }) =>
          Effect.gen(function* () {
            const doc = yield* page.open({ html })
            yield* doc.expectAbsent(marked)
            yield* keyboard.press(Shortcut)
            yield* doc.expectAttached(marked)
          }),
      }),`
      }
    ]
  `
}

interface Report {
  readonly status: string
  readonly strict?: boolean
  readonly stale: boolean
  readonly evidence: readonly {
    id: string
    status: string
    required?: string
    followed?: string
    closed?: string
    grade?: string
  }[]
  readonly diagnostics: readonly { code: string }[]
  readonly unverified: readonly { id: string; reason: string; next: string; rerun: string }[]
  readonly receipts: readonly {
    readonly scenarios?: readonly { name: string; status: string }[]
  }[]
}

using tmp = workspace()

async function verify(kind: string, sources: Record<string, string>, ...flags: string[]) {
  const cwd = project(tmp.path, [kind, ...flags].join(""), sources)
  const child = Bun.spawn(
    [process.execPath, cli, "verify", "--clean", "--target", target, "--json", ...flags],
    {
      cwd,
      stdout: "pipe",
      stderr: "inherit",
      timeout: 170_000,
    },
  )
  const stdout = await new Response(child.stdout).text()
  await child.exited
  assert.ok(stdout.startsWith("{"), stdout)
  const report: Report = JSON.parse(stdout)
  assert.ok(report.receipts, stdout)
  const cases = report.receipts.flatMap(({ scenarios }) => scenarios ?? [])
  if (!cases.length || cases.some(({ status }) => status !== "passed")) console.log(stdout)
  assert.ok(cases.length)
  assert.deepEqual([...new Set(cases.map(({ status }) => status))], ["passed"], kind)
  const ids = (items: readonly { id: string }[]) =>
    [...new Set(items.map(({ id }) => id))].filter((id) => id.includes("/")).sort()
  return {
    report,
    exit: child.exitCode,
    verified: ids(report.evidence.filter(({ status }) => status === "passed")),
    unverified: ids(report.unverified),
  }
}

const proven = [
  ...(chrome ? ["NewTab/Pin"] : []),
  ...(native ? ["Panel/Copy"] : []),
  "Panel/Load",
  "Panel/Mark",
  "Panel/Save",
  "Panel/Shortcuts",
]
// No case uses the command that does nothing, and the host has no clipboard of its own.
const missing = [...(native ? [] : ["Panel/Copy"]), "Panel/Idle"]

const commands = (kind: Catalog) => ({ ...files, "lapel.tests.ts": catalog(kind) })
const [unnamed, named, idle, relaxed] = await Promise.all([
  verify("unnamed", commands("unnamed"), "--strict"),
  verify("named", commands("named"), "--strict"),
  verify("idle", commands("idle"), "--strict"),
  verify("unnamed", commands("unnamed")),
])
for (const { report, exit } of [unnamed, named, idle]) {
  assert.equal(report.strict, true)
  assert.equal(report.status, "incomplete")
  assert.equal(exit, 1)
}
assert.deepEqual(unnamed.verified, [])
assert.deepEqual(unnamed.unverified, [...proven, ...missing].sort())
assert.deepEqual(named.verified, proven)
assert.deepEqual(named.unverified, missing)
// Every named input was a real click, also in Chrome's popup.
const grades = named.report.evidence.flatMap(({ required, grade }) =>
  required?.endsWith(".command") ? grade : [],
)
assert.deepEqual([...new Set(grades)], ["browser-triggered"])
// The case that named a click without a result says so.
assert.match(
  idle.report.unverified.find(({ id }) => id === "Panel/Save")?.next ?? "",
  /no check after it saw a change/,
)
assert.match(
  unnamed.report.unverified.find(({ id }) => id === "Panel/Save")?.next ?? "",
  /No click names this command/,
)
assert.deepEqual(idle.verified, [])
assert.deepEqual(idle.unverified, [...proven, ...missing].sort())
for (const { id, next, rerun } of unnamed.report.unverified) {
  assert.ok(next.length > 0, id)
  assert.match(rerun, /--target (?:chrome|firefox)/, id)
}
// Without --strict the same gaps leave the result as it was.
assert.equal(relaxed.report.strict, undefined)
assert.equal(relaxed.report.status, "passed")
assert.equal(relaxed.exit, 0)
console.log(`${target}: named inputs proved ${proven.join(", ")}`)

const [saved, unchecked, complete] = await Promise.all(
  (["saved", "unchecked", "complete"] as const).map((kind) =>
    verify(
      kind,
      { ...settings, "lapel.tests.ts": settingsCatalog(settingsCatalogs[kind]) },
      "--strict",
    ),
  ),
)
assert.ok(saved && unchecked && complete)
const codes = ({ report }: typeof saved) => report.diagnostics.map(({ code }) => code)
assert.deepEqual(saved.verified, ["Panel/FollowSettings"])
assert.deepEqual(saved.unverified, ["Panel/SaveSettings"])
assert.ok(codes(saved).includes("VerifyUnverifiedCommands"))
assert.ok(!codes(saved).includes("VerifyUnverifiedAutomatic"))
assert.ok(codes(saved).includes("VerifyLifecyclePersistence"))
assert.deepEqual(unchecked.verified, [])
assert.ok(codes(unchecked).includes("VerifyUnverifiedAutomatic"))
assert.deepEqual(complete.report.unverified, [])
assert.equal(complete.report.status, "passed")
assert.equal(complete.exit, 0)
const found = (required: string) =>
  complete.report.evidence.find((item) => item.required === required)
assert.equal(found("popup.automatic")?.followed, "storage.seed")
assert.equal(found("lifecycle.persistence")?.closed, chrome ? "same-task" : "next-step")
console.log(`${target}: a subscription, a closing click and strict verification passed`)
