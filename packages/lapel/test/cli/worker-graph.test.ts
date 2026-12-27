import { expect, test } from "bun:test"
import { appendFileSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  cleanPlan,
  loadInspection,
  saveBaseline,
  selectChanges,
} from "../../src/cli/change-select.ts"
import { requirements } from "../../src/cli/proof.ts"
import { projectReport } from "../../src/cli/report.ts"
import { snapshot } from "../../src/cli/revision.ts"

function project(path: string) {
  const file = (name: string, code: string) => writeFileSync(join(path, name), code)
  file(
    "extension.ts",
    `
    import { Effect } from "effect"
    import { Extension } from "@lapeljs/core"
    import { Capture, Panel, Reader } from "./resources.ts"
    export default Extension.make("Notes", { name: "Notes", version: "1" },
      Effect.all([Capture, Panel, Reader]))
  `,
  )
  file(
    "resources.ts",
    `
    import { Schema } from "effect"
    import { Action } from "@lapeljs/core"
    import * as Chrome from "@lapeljs/core/chrome"
    export const Panel = Chrome.Popup("Panel", { title: "Notes", entry: "./panel.ts" })
    export const Reader = Chrome.ContentScript("Reader", {
      entry: "./reader.ts", injection: "automatic", world: "isolated",
      matches: ["https://example.test/*"], runAt: "document_start",
      actions: { Stop: Action.make({}) },
    })
    export const Toggle = Schema.Struct({ enabled: Schema.Boolean })
    export const Capture = Chrome.Worker("Capture", {
      entry: "./worker.ts", permissions: { webNavigation: "Observe navigation" },
      actions: {
        Pause: Action.make({ from: [Panel], payload: Toggle }),
        Status: Action.make({ from: [Panel, Reader], success: Toggle }),
      },
    })
    export const Settings = Chrome.Storage.record("Settings", {
      area: "local", fields: { enabled: Schema.Boolean },
    })
  `,
  )
  file(
    "pause.ts",
    `
    import { Effect } from "effect"
    export const pause = ({ stop }) => stop.at({ tabId: 1, frameId: 0 })().pipe(Effect.ignore)
  `,
  )
  file(
    "queries.ts",
    `
    import { Effect } from "effect"
    export const status = () => Effect.succeed({ enabled: true })
    export const visit = () => Effect.void
  `,
  )
  file(
    "worker.ts",
    `
    import * as Chrome from "@lapeljs/core/chrome"
    import { Capture, Reader, Settings } from "./resources.ts"
    import { pause } from "./pause.ts"
    import { status, visit } from "./queries.ts"
    export default Capture.implement({
      actions: {
        Pause: { uses: { stop: Reader.Stop }, run: pause },
        Status: { uses: { read: Settings.read, sender: Chrome.sender }, run: status },
      },
      events: {
        Visit: { source: Chrome.Navigation.committed, uses: {}, run: visit },
      },
    })
  `,
  )
  file(
    "reader.ts",
    `
    import { Effect } from "effect"
    import { Capture, Reader } from "./resources.ts"
    export default Reader.implement({
      uses: { status: Capture.Status },
      run: () => Effect.succeed({ Stop: () => Effect.void }),
    })
  `,
  )
  file(
    "panel.ts",
    `
    import { Effect, Schema } from "effect"
    import { UiSchema } from "effect/ui"
    import { Html } from "effect/ui/html"
    import { Panel, Capture } from "./resources.ts"
    const M = UiSchema.TaggedEnum({ Done: {} })
    export const commands = Panel.commands(M, {
      Pause: { uses: { pause: Capture.Pause },
        run: ({ pause }) => pause({ enabled: false }).pipe(Effect.ignore, Effect.as(M.Done())) },
      Refresh: { uses: { status: Capture.Status },
        run: ({ status }) => status().pipe(Effect.ignore, Effect.as(M.Done())) },
    }, { onDefect: () => M.Done() })
    const component = Html.component({
      name: "Notes", model: Schema.Struct({}), message: M,
    }).make({
      init: ($) => $.set({}).run(commands.Refresh.make()),
      update: { Done: ($) => $.model },
      view: (h) => h.p("Notes"),
    })
    export default Panel.implement({ commands, component })
  `,
  )
  file(
    "lapel.tests.ts",
    `
    import { Effect } from "effect"
    import { play, worker } from "@lapeljs/core/testing"
    export default [
      worker("Capture/Pause", import.meta.url, Effect.die("PRIVATE")),
      worker("Capture/Status", import.meta.url, Effect.die("PRIVATE")),
      ...["Panel/Pause", "Panel/Refresh", "Reader/Stop"]
        .map((id) => play(id, import.meta.url, Effect.die("PRIVATE"))),
    ]
  `,
  )
  return join(path, "extension.ts")
}

test("inspection follows popup, worker and automatic actions across their own hosts", async () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".operations-"))
  const entry = project(dir.path)
  const panel = await projectReport("inspect", entry, "Panel/Pause")
  expect(panel).toMatchObject({
    ok: true,
    uses: [
      expect.objectContaining({
        id: "Capture/Pause",
        type: "Chrome.WorkerAction",
        host: "worker",
        owner: "Capture",
        operation: "worker-rpc",
        transport: "worker-rpc",
        from: ["Panel"],
        payload: "Toggle",
        definition: "resources.ts",
        implementation: "worker.ts",
        handler: { file: "pause.ts", name: "pause", isolated: true },
        consumers: ["Panel/Pause"],
      }),
    ],
    dependencies: expect.arrayContaining([
      expect.objectContaining({
        id: "Capture/Pause",
        uses: [
          expect.objectContaining({ id: "Reader/Stop", transport: "script-rpc", host: "content" }),
        ],
      }),
      expect.objectContaining({
        id: "Reader/Stop",
        owner: "Reader",
        implementation: "reader.ts",
        host: "content",
      }),
      expect.objectContaining({ id: "Reader/start", host: "content" }),
      expect.objectContaining({ id: "Capture/Status", host: "worker", success: "Toggle" }),
      expect.objectContaining({
        id: "StorageRecord/Settings/read",
        definition: "resources.ts",
        area: "local",
        keys: ["enabled"],
      }),
    ]),
    permissions: ["storage"],
  })
  expect(JSON.stringify(panel)).not.toContain(dir.path)
  expect(await projectReport("inspect", entry, "Capture/Status")).toMatchObject({
    callers: expect.arrayContaining([
      expect.objectContaining({ from: "Panel/Refresh", host: "popup", transport: "worker-rpc" }),
      expect.objectContaining({ from: "Reader/start", host: "content", transport: "worker-rpc" }),
    ]),
    consumers: ["Panel/Refresh", "Reader/start"],
  })
  expect(await projectReport("inspect", entry, "Capture/Visit")).toMatchObject({
    owner: "Capture",
    host: "worker",
    source: "webNavigation.onCommitted",
    permissions: ["webNavigation"],
    missingLayers: expect.arrayContaining(["worker"]),
  })
}, 20_000)

test("invalid callers and missing event grants point to the worker API", async () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".operations-"))
  const entry = project(dir.path)
  const file = join(dir.path, "resources.ts")
  const declarations = readFileSync(file, "utf8")
  const next = "bun lapel api Chrome.Worker --json"
  writeFileSync(file, declarations.replace("from: [Panel]", "from: [Reader]"))
  expect(await projectReport("inspect", entry)).toMatchObject({
    ok: false,
    code: "LAPEL_ACTION_CALLER",
    source: "panel.ts",
    resource: "Panel/Pause",
    binding: "Capture/Pause",
    expected: ["Reader"],
    actual: "Panel",
    next,
  })
  writeFileSync(file, declarations.replace('webNavigation: "Observe navigation"', ""))
  expect(await projectReport("inspect", entry)).toMatchObject({
    ok: false,
    code: "LAPEL_WORKER_PERMISSION",
    capability: "webNavigation",
    source: "worker.ts",
    resource: "Capture/Visit",
    next,
  })
}, 20_000)

test("handler edits reach operation consumers without claiming their tests ran", async () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".operations-"))
  const entry = project(dir.path)
  const base = { ref: "HEAD", commit: "1".repeat(40), ...snapshot(entry) }
  saveBaseline(entry, "chrome", await loadInspection(entry, "chrome"))
  const check = () => projectReport("check", entry, "changed")
  await check()
  appendFileSync(join(dir.path, "pause.ts"), "\n// pause changed\n")
  const delta = {
    changed: ["pause.ts"],
    affected: {
      ids: ["Capture", "Capture/Pause", "Panel", "Panel/Pause"],
      actions: ["Capture/Pause"],
    },
    coverage: { unverifiedEntries: ["Capture"] },
  }
  expect(await check()).toMatchObject({ ...delta, checks: { tests: "not-run" } })
  const plan = selectChanges(entry, "chrome", await loadInspection(entry, "chrome"), base)
  expect(plan).toMatchObject(delta)
  expect(plan.affected.tests.map(({ id }) => id).sort()).toEqual(["Capture/Pause", "Panel/Pause"])
  appendFileSync(join(dir.path, "reader.ts"), "\n// script changed\n")
  expect(await check()).toMatchObject({
    affected: { actions: ["Capture/Pause", "Reader/Stop"] },
    coverage: { unverifiedEntries: ["Capture", "Reader"] },
  })
  // Another export could also feed the event and status handlers. Keep
  // following the import to the host, even on a subsequent edit.
  appendFileSync(join(dir.path, "pause.ts"), "\nexport const shared = 1\n")
  await check()
  appendFileSync(join(dir.path, "pause.ts"), "\n// shared helper changed\n")
  expect(await check()).toMatchObject({
    affected: {
      ids: expect.arrayContaining([
        "Capture/Status",
        "Capture/Pause",
        "Capture/Visit",
        "Panel/Refresh",
      ]),
    },
  })
}, 20_000)

test("an inline authorization policy can depend on a sibling handler", async () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".operations-"))
  const entry = project(dir.path)
  const file = join(dir.path, "worker.ts")
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace(
      "run: status",
      "authorize: () => pause.length === 1, run: status",
    ),
  )
  const check = () => projectReport("check", entry, "changed")
  expect(await check()).toMatchObject({ ok: true })
  const handler = join(dir.path, "pause.ts")
  writeFileSync(handler, readFileSync(handler, "utf8").replace("({ stop })", "({ stop }, input)"))
  expect(await check()).toMatchObject({
    changed: ["pause.ts"],
    affected: { ids: expect.arrayContaining(["Capture/Status", "Panel/Refresh", "Capture/Pause"]) },
  })
}, 20_000)

test("a covered operation links exact browser cases and selects full owner groups only at that layer", async () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".operations-"))
  const entry = project(dir.path)
  const installation = {
    network: "offline",
    origins: ["https://example.test"],
    previous: { sha256: "b".repeat(64) },
  }
  writeFileSync(
    join(dir.path, "lapel.tests.ts"),
    `
    import { BrowserTest, play, worker } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    import { Capture, Reader } from "./resources.ts"
    const installed = {
      target: Reader,
      installation: ${JSON.stringify(installation)},
      uses: { extension: BrowserTest.Extension, page: BrowserTest.Page, popup: BrowserTest.Popup },
      run: () => Effect.die("PRIVATE"),
    }
    export default [
      BrowserTest.scenario("PauseReader", { ...installed, covers: [Capture.Pause] }),
      play("Reader", import.meta.url, Effect.die("PRIVATE")),
      worker("Capture/Status", import.meta.url, Effect.die("PRIVATE")),
      BrowserTest.scenario("StatusReader", { ...installed, covers: [Capture.Status] }),
    ]
  `,
  )
  const inspection = await loadInspection(entry, "chrome")
  const registered = inspection.tests.filter((test) => test.layer === "browser")
  expect(registered).toMatchObject([
    { id: "Reader", name: "PauseReader", covers: ["Capture/Pause"], installation },
    { id: "Reader", name: "StatusReader", covers: ["Capture/Status"], installation },
  ])
  const pause = await projectReport("inspect", entry, "Capture/Pause")
  expect(pause).toMatchObject({
    tests: [registered[0]],
    missingLayers: ["story", "scene", "play", "worker", "toolbar"],
  })
  expect(JSON.stringify(pause)).not.toContain("PRIVATE")
  const clean = cleanPlan(entry, "chrome", inspection)
  expect(clean.affected.tests).toEqual([...inspection.tests])
  expect(clean.coverage).toMatchObject({
    unverifiedActions: ["Capture/Pause", "Capture/Status"],
    unverifiedEntries: ["Capture", "Reader"],
  })
  const base = { ref: "HEAD", commit: "1".repeat(40), ...snapshot(entry) }
  saveBaseline(entry, "chrome", inspection)
  const check = () => projectReport("check", entry, "changed")
  expect(await check()).toMatchObject({ ok: true })
  appendFileSync(join(dir.path, "pause.ts"), "\n// pause changed\n")
  const delta = {
    affected: {
      ids: ["Capture", "Capture/Pause", "Panel", "Panel/Pause"],
      tests: registered,
    },
    coverage: { unverifiedActions: ["Capture/Pause"], unverifiedEntries: ["Capture"] },
  }
  expect(await check()).toMatchObject({ ...delta, checks: { tests: "not-run" } })
  const changed = selectChanges(entry, "chrome", await loadInspection(entry, "chrome"), base)
  expect(changed).toMatchObject(delta)
  expect(changed.affected.tests).toEqual(registered)
  expect(changed.coverage.missingBrowser).toEqual(["Panel/Pause"])
  expect(await check()).toMatchObject({ affected: { ids: [], tests: [] } })

  // A stale or untyped registration must not advertise a covered operation
  // that the worker cannot serve, even through a focused inspection.
  const catalog = join(dir.path, "lapel.tests.ts")
  writeFileSync(
    catalog,
    readFileSync(catalog, "utf8").replace("covers: [Capture.Pause]", "covers: [Reader.Stop]"),
  )
  expect(await projectReport("inspect", entry, "Reader/Stop")).toMatchObject({
    ok: false,
    code: "LAPEL_INSTALLATION_TARGET",
  })
}, 20_000)

test("a coverage edit tracks old and new operations without spreading to unrelated tests", async () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".operations-"))
  const entry = project(dir.path)
  const scenario = (covers: string) =>
    writeFileSync(
      join(dir.path, "capture.case.ts"),
      `
    import { BrowserTest } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    import { Capture, Reader } from "./resources.ts"
    const options = {
      source: import.meta.url, target: Capture,
      installation: { network: "offline", origins: ["https://example.test"] },
      uses: { page: BrowserTest.Page, popup: BrowserTest.Popup },
      run: () => Effect.die("PRIVATE"),
    }
    export default [
      BrowserTest.scenario("Watch", { ...options, ${covers} }),
      BrowserTest.scenario("Sibling", { ...options, covers: [Capture.Pause] }),
    ]
  `,
    )
  writeFileSync(
    join(dir.path, "other.case.ts"),
    `
    import { play, worker } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    export default [
      worker("Capture/Visit", import.meta.url, Effect.void),
      worker("Capture/Status", import.meta.url, Effect.void),
      play("Panel/Refresh", import.meta.url, Effect.void),
    ]
  `,
  )
  writeFileSync(
    join(dir.path, "lapel.tests.ts"),
    `
    import capture from "./capture.case.ts"
    import other from "./other.case.ts"
    export default [...capture, ...other]
  `,
  )
  const check = () => projectReport("check", entry, "changed")
  scenario("")
  expect(await check()).toMatchObject({ ok: true })
  const initial = await loadInspection(entry, "chrome")
  const base = { ref: "HEAD", commit: "1".repeat(40), ...snapshot(entry) }
  saveBaseline(entry, "chrome", initial)
  const group = initial.tests.filter((test) => test.layer === "browser")
  expect(group.map((test) => test.name)).toEqual(["Watch", "Sibling"])
  const delta = {
    changed: ["capture.case.ts"],
    affected: {
      ids: ["Capture", "Reader"],
      tests: [
        { id: "Capture", name: "Watch" },
        { id: "Capture", name: "Sibling" },
      ],
    },
    coverage: { unverifiedEntries: ["Capture", "Reader"] },
  }
  scenario("covers: [Reader]")
  expect(await check()).toMatchObject(delta)
  const added = await loadInspection(entry, "chrome")
  const addition = selectChanges(entry, "chrome", added, base)
  expect(addition).toMatchObject(delta)
  expect(addition.affected.tests).toEqual(added.tests.filter((test) => test.layer === "browser"))
  expect(requirements(added, addition).find((item) => item.id === "Reader")).toMatchObject({
    id: "Reader",
    required: "page.expectScript",
    registrations: ["Capture"],
    installedScenario: "Watch",
  })
  const withReader = { ...base, ...snapshot(entry) }
  saveBaseline(entry, "chrome", added)
  scenario("covers: [Capture.Status]")
  expect(await check()).toMatchObject({
    ...delta,
    affected: { ...delta.affected, ids: ["Capture", "Capture/Status", "Reader"] },
    coverage: { ...delta.coverage, unverifiedActions: ["Capture/Status"] },
  })
  scenario("")
  const removed = await loadInspection(entry, "chrome")
  const removal = selectChanges(entry, "chrome", removed, withReader)
  expect(removal).toMatchObject(delta)
  expect(requirements(removed, removal).some((item) => item.id === "Reader")).toBe(false)
  expect(await check()).toMatchObject({
    affected: { ids: ["Capture", "Capture/Status"], tests: group },
    coverage: { unverifiedActions: ["Capture/Status"] },
  })
}, 20_000)

test("isolated handler edits reach tests importing the host without selecting all its entries", async () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".operations-"))
  const entry = project(dir.path)
  appendFileSync(entry, '\nimport "./worker.ts"\n')
  writeFileSync(
    join(dir.path, "host.ts"),
    `
    import * as Test from "@lapeljs/core/browser/testing"
    import { Capture } from "./resources.ts"
    import worker from "./worker.ts"
    export const host = Test.workerHost(Capture, worker)
  `,
  )
  writeFileSync(
    join(dir.path, "status.case.ts"),
    `
    import { worker } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    import { Capture } from "./resources.ts"
    import { host } from "./host.ts"
    export default worker("Capture/Status", import.meta.url, Effect.gen(function* () {
      yield* host.setup
      yield* host.call(Capture.Pause, { enabled: false })
      yield* host.call(Capture.Status)
    }))
  `,
  )
  writeFileSync(
    join(dir.path, "unrelated.ts"),
    `
    import { worker } from "@lapeljs/core/testing"
    import { Effect } from "effect"
    export default worker("Capture/Visit", import.meta.url, Effect.void)
  `,
  )
  writeFileSync(
    join(dir.path, "lapel.tests.ts"),
    `
    import status from "./status.case.ts"
    import visit from "./unrelated.ts"
    export default [status, visit]
  `,
  )
  const check = () => projectReport("check", entry, "changed")
  expect(await check()).toMatchObject({ ok: true })
  const base = { ref: "HEAD", commit: "1".repeat(40), ...snapshot(entry) }
  saveBaseline(entry, "chrome", await loadInspection(entry, "chrome"))
  appendFileSync(join(dir.path, "pause.ts"), "\n// change pause\n")
  const delta = {
    changed: ["pause.ts"],
    affected: {
      ids: ["Capture", "Capture/Pause", "Capture/Status", "Panel", "Panel/Pause"],
      tests: [{ id: "Capture/Status", layer: "worker", file: "status.case.ts" }],
    },
  }
  expect(await check()).toMatchObject(delta)
  const plan = selectChanges(entry, "chrome", await loadInspection(entry, "chrome"), base)
  expect(plan).toMatchObject(delta)
  expect(plan.affected.ids).not.toContain("Capture/Visit")
}, 20_000)

test("a local ContentUI binding can capture a sibling overlay command", async () => {
  using dir = mkdtempDisposableSync(join(import.meta.dir, ".operations-"))
  const entry = join(dir.path, "extension.ts")
  writeFileSync(
    entry,
    `
    import { Extension } from "@lapeljs/core"
    import * as Chrome from "@lapeljs/core/chrome"
    export const Notes = Chrome.Overlay("Notes", {
      entry: "./notes.ts", injection: "automatic", world: "isolated",
      matches: ["https://example.test/*"], runAt: "document_start",
    })
    export default Extension.make("App", { name: "App", version: "1" }, Notes)
  `,
  )
  writeFileSync(
    join(dir.path, "save.ts"),
    `
    import { Effect } from "effect"
    export const save = () => Effect.succeed({ _tag: "Done" })
  `,
  )
  writeFileSync(
    join(dir.path, "show.ts"),
    `
    import { Effect } from "effect"
    export const show = ({ notice }) => notice().pipe(Effect.as({ _tag: "Done" }))
  `,
  )
  writeFileSync(
    join(dir.path, "notes.ts"),
    `
    import { ContentUI } from "@lapeljs/core/browser"
    import { Effect, Schema } from "effect"
    import { UiSchema } from "effect/ui"
    import { Html } from "effect/ui/html"
    import { Notes } from "./extension.ts"
    import { save } from "./save.ts"
    import { show } from "./show.ts"
    const notice = ContentUI("Notice", {
      uses: {}, run: (_, session) => save().pipe(Effect.andThen(Effect.sync(session.ready))),
    })
    const M = UiSchema.TaggedEnum({ Done: {} })
    const commands = Notes.commands(M, {
      Save: { uses: {}, run: save },
      Show: { uses: { notice: notice.start }, run: show },
    }, { onDefect: () => M.Done() })
    const component = Html.component({
      name: "Notes", model: Schema.Struct({}), message: M,
    }).make({
      init: ($) => $.set({}).run(commands.Show.make()),
      update: { Done: ($) => $.model },
      view: (h) => h.p("Notes"),
    })
    export default Notes.implement({
      commands, component, mount: { type: "shadow", host: "note-overlay", root: "notes" },
    })
  `,
  )
  const check = () => projectReport("check", entry, "changed")
  expect(await check()).toMatchObject({ ok: true })
  appendFileSync(join(dir.path, "save.ts"), "\n// save changed\n")
  expect(await check()).toMatchObject({
    changed: ["save.ts"],
    affected: { ids: expect.arrayContaining(["Notes/Show", "Notes/Save"]) },
  })
}, 20_000)

for (const nested of [false, true]) {
  test(`a ${nested ? "nested" : "direct"} binding can capture a sibling handler`, async () => {
    using dir = mkdtempDisposableSync(join(import.meta.dir, ".operations-"))
    const entry = project(dir.path)
    const worker = join(dir.path, "worker.ts")
    const queries = join(dir.path, "queries.ts")
    const handler = join(dir.path, "pause.ts")
    writeFileSync(
      handler,
      'import { Effect } from "effect"\nexport const pause = () => Effect.void',
    )
    writeFileSync(
      queries,
      readFileSync(queries, "utf8").replace(
        "() => Effect.succeed({ enabled: true })",
        "({ check }) => check().pipe(Effect.as({ enabled: true }))",
      ),
    )
    // The outer binding has a known definition outside the worker. Only its
    // child captures the worker's direct import of pause.
    if (nested)
      writeFileSync(
        join(dir.path, "outer.ts"),
        `
      import { Binding } from "@lapeljs/core"
      import { Helper } from "./worker.ts"
      export const Outer = Binding.make("Outer", {
        uses: { get helper() { return Helper } }, run: ({ helper }) => helper(),
      })
    `,
      )
    const original = readFileSync(worker, "utf8")
    writeFileSync(
      worker,
      `
      import { Binding } from "@lapeljs/core"
      ${nested ? 'import { Outer } from "./outer.ts"' : ""}
      ${nested ? "export" : ""} const Helper = Binding.make("Helper", { uses: {}, run: () => pause() })
      ${original.replace("read: Settings.read", `check: ${nested ? "Outer" : "Helper"}`)}
    `,
    )
    const check = () => projectReport("check", entry, "changed")
    expect(await check()).toMatchObject({ ok: true })
    writeFileSync(handler, readFileSync(handler, "utf8").replace("Effect.void", "Effect.sleep(1)"))
    expect(await check()).toMatchObject({
      changed: ["pause.ts"],
      affected: {
        ids: expect.arrayContaining([
          "Capture/Pause",
          "Capture/Status",
          "Panel/Refresh",
          "Reader/start",
        ]),
        tests: expect.arrayContaining([
          expect.objectContaining({ id: "Capture/Status", layer: "worker" }),
          expect.objectContaining({ id: "Panel/Refresh", layer: "play" }),
        ]),
      },
    })
  }, 20_000)
}
