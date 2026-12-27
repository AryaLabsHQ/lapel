import { expect, test } from "bun:test"
import { Extension } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"
import * as Binding from "../../src/binding.ts"

const metadata = { name: "Example", version: "1" }
const worker = {
  id: "Capture",
  entry: "file:///worker.ts",
  hosts: { "https://z.test/*": "Fetch articles", "https://a.test/*": "Fetch images" },
  permissions: {
    storage: "Remember preferences",
    debugger: "Inspect requests",
    unlimitedStorage: "Archive articles",
    webNavigation: "Observe navigation",
    activeTab: "Read selected tab",
  },
}
const script = {
  id: "Reader",
  entry: "file:///reader.ts",
  file: "content/Reader.js",
  automatic: { matches: ["https://news.test/articles/*"], runAt: "document_start" },
  actions: [],
} as const

function graph(fields: Partial<Extension.TargetGraph>): Extension.Graph {
  return {
    id: "Example",
    metadata,
    targets: [
      {
        metadata,
        target: Chrome.Target(),
        omissions: [],
        menus: [],
        commands: [],
        commandProps: {},
        scripts: [],
        resources: [],
        bindings: [],
        permissions: {},
        ...fields,
      },
    ],
  }
}

test("an explicit worker needs no commands and keeps API reasons separate from host grants", () => {
  const permissions = Object.fromEntries(
    Object.entries(worker.permissions).map(([name, reason]) => [name, [`Capture: ${reason}`]]),
  )
  const plan = Effect.runSync(Chrome.compile(graph({ worker, permissions })))
  expect(plan.manifest).toEqual({
    ...metadata,
    manifest_version: 3,
    minimum_chrome_version: "106",
    background: { service_worker: "worker.js", type: "module" },
    permissions: ["activeTab", "debugger", "storage", "unlimitedStorage", "webNavigation"],
    host_permissions: ["https://a.test/*", "https://z.test/*"],
  })
  expect(plan.permissions).toEqual(permissions)
  expect(plan.worker?.hosts).toEqual(worker.hosts)
})

test("only automatic scripts are injected and their matches grant no extra permissions", () => {
  const onDemand = { id: "Click", entry: "file:///click.ts", file: "content/Click.js", actions: [] }
  const { manifest } = Effect.runSync(Chrome.compile(graph({ scripts: [onDemand, script] })))
  expect(manifest).toEqual({
    ...metadata,
    manifest_version: 3,
    minimum_chrome_version: "106",
    permissions: [],
    content_scripts: [
      {
        js: ["content/Reader.js"],
        matches: ["https://news.test/articles/*"],
        run_at: "document_start",
      },
    ],
  })
})

test("compilation rejects unsafe patterns even in a modified graph", () => {
  const badHost = { ...worker, hosts: { "https://news.test/articles/*": "Read articles" } }
  const badScript = { ...script, automatic: { ...script.automatic, matches: ["*://*/*"] } }
  expect(
    Effect.runSync(Effect.flip(Chrome.compile(graph({ worker: badHost })))).details,
  ).toMatchObject({ code: "LAPEL_MANIFEST", field: "hosts", resource: "Capture" })
  expect(
    Effect.runSync(Effect.flip(Chrome.compile(graph({ scripts: [badScript] })))).details,
  ).toMatchObject({ code: "LAPEL_MANIFEST", field: "matches", resource: "Reader" })
})

test("worker permissions require an explicit Chrome worker grant and cannot be charged by a binding", async () => {
  for (const permission of ["debugger", "webNavigation", "unlimitedStorage"] as const) {
    const permissions = { [permission]: ["unexpected"] }
    const source = graph({ worker: { ...worker, permissions: {} }, permissions })
    expect(Effect.runSync(Effect.flip(Chrome.compile(source))).details).toMatchObject({
      code: "LAPEL_TARGET_UNSUPPORTED",
      capability: permission,
    })
    // @ts-expect-error unchecked declarations cannot request worker-only permissions via bindings
    const binding = Binding.link("Page/Read", "use", "unsafe", [permission], { host: "content" })
    const definition = Extension.make("Example", metadata, binding)
    expect(
      (await Effect.runPromise(Effect.flip(Extension.plan(definition)))).details,
    ).toMatchObject({ code: "LAPEL_TARGET_UNSUPPORTED", capability: permission })
  }
})

test("other targets reject Chrome resources and worker-only permission requirements", () => {
  for (const [target, compile] of [
    [Firefox.Target({ id: "test@example.org" }), Firefox.compile],
    [Safari.Target(), Safari.compile],
  ] as const) {
    for (const fields of [
      { worker },
      { scripts: [script] },
      { permissions: { debugger: ["unexpected"] } },
    ]) {
      const error = Effect.runSync(Effect.flip(compile(graph({ target, ...fields }))))
      expect(error.details).toMatchObject({ code: "LAPEL_TARGET_UNSUPPORTED", target: target.name })
    }
  }
})
