import { expect, test } from "bun:test"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import framework from "../../package.json" with { type: "json" }

const root = resolve(import.meta.dir, "../../../..")
const cli = join(root, "node_modules/.bin/lapel")

function run(cwd: string, args: string[], status = 0) {
  const result = Bun.spawnSync([process.execPath, ...args], { cwd })
  expect(result.exitCode, result.stderr.toString()).toBe(status)
  return (status && !args.includes("--json") ? result.stderr : result.stdout).toString()
}

test("create in an empty working directory preserves the directory itself", () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-project-"))
  const inode = statSync(temp.path).ino
  run(temp.path, [cli, "create", "."])
  expect(statSync(temp.path).ino).toBe(inode)
  expect(existsSync(join(temp.path, "extension.ts"))).toBe(true)
})

test("create resolves the source checkout from the physical directory of an external project", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-starter-"))
  const parent = join(temp.path, "nested", "physical", "parent")
  mkdirSync(parent, { recursive: true })
  const alias = join(temp.path, "short")
  symlinkSync(parent, alias)
  run(root, [cli, "create", join(alias, "project")])
  const project = join(parent, "project")
  const { compilerOptions } = JSON.parse(readFileSync(join(project, "tsconfig.json"), "utf8"))
  expect(compilerOptions).toMatchObject({ strict: true, exactOptionalPropertyTypes: true })
  const { dependencies } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"))
  const dependency = resolve(
    realpathSync(project),
    dependencies["@lapeljs/core"].replace(/^file:/, ""),
  )
  expect(dependency).toBe(realpathSync(join(root, "packages/lapel")))
})

test("installed binaries pin the exact package version without depending on the CLI cache", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-installed-"))
  const source = join(root, "packages/lapel")
  const installed = join(temp.path, "node_modules/@lapeljs/core")
  cpSync(join(source, "src"), join(installed, "src"), { recursive: true })
  cpSync(join(source, "package.json"), join(installed, "package.json"))
  symlinkSync(join(source, "node_modules"), join(installed, "node_modules"), "dir")
  for (const [name, bin] of Object.entries(framework.bin)) {
    const project = join(temp.path, name)
    run(root, [join(installed, bin), ...(name === "lapel" ? ["create"] : []), project])
    const { dependencies } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"))
    expect(dependencies).toEqual({
      "@lapeljs/core": framework.version,
      effect: framework.devDependencies.effect,
    })
  }
})

test("the local binaries create a project and package the inspected plan", async () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-project-"))
  const project = join(temp.path, "My Extension")
  run(root, [join(root, "node_modules/.bin/create-lapel"), project])
  expect(run(root, [cli, "create", project], 1)).toContain("Refusing to replace")
  const inspect = run(project, [cli, "inspect"])
  expect(inspect).toContain("activeTab  mark-page → invoke → Page/Mark")
  // A relative content entry follows the extension, even when the caller is elsewhere.
  const entry = join(project, "extension.ts")
  const graph = JSON.parse(run(root, [cli, "inspect", entry, "--json"]))
  expect(graph.manifest.permissions).toEqual(["activeTab", "scripting"])
  expect(graph.scripts[0].entry).toBe("page.ts")
  expect(graph.tests).toEqual([
    {
      file: "lapel.tests.ts",
      id: "mark-page",
      name: "OutlinePage",
      layer: "browser",
      uses: ["keyboard", "page"],
    },
  ])
  expect(JSON.stringify(graph)).not.toContain("file://")
  const outdir = join(project, "dist")
  expect(existsSync(outdir)).toBe(false)
  const assets = join(project, "public")
  mkdirSync(assets)
  const icon = Buffer.from([0, 255, 1, 2])
  writeFileSync(join(assets, "icon.png"), icon)
  writeFileSync(join(assets, ".env"), "hidden")
  run(root, [cli, "build", entry])
  expect(JSON.parse(readFileSync(join(outdir, "manifest.json"), "utf8"))).toEqual(graph.manifest)
  const zip = run(project, [cli, "zip"])
    .trim()
    .replace(/^Packaged /, "")
  const bytes = readFileSync(zip)
  const files = await new Bun.Archive(bytes).files()
  expect([...files.keys()].sort()).toEqual([
    "content/Page.js",
    "icon.png",
    "manifest.json",
    "worker.js",
  ])
  const image = files.get("icon.png")
  if (!image) throw new Error("Missing icon.png")
  expect(Buffer.from(await image.arrayBuffer())).toEqual(icon)
  expect(await files.get("manifest.json")?.text()).toBe(
    readFileSync(join(outdir, "manifest.json"), "utf8"),
  )
  expect(run(project, [cli, "zip"]).trim()).toBe(`Packaged ${zip}`)
  expect(readFileSync(zip)).toEqual(bytes)
  writeFileSync(zip, "edited")
  expect(run(project, [cli, "zip"], 1)).toContain("Refusing to overwrite")
  expect(readFileSync(zip, "utf8")).toBe("edited")
}, 20000)

test("diagnoses missing definitions and invalid plans without emitting output", () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-project-"))
  expect(run(temp.path, [cli, "inspect"], 1)).toContain("Cannot load extension.ts")
  const path = join(temp.path, "extension.ts")
  writeFileSync(path, "export default {}")
  expect(run(temp.path, [cli, "build"], 1)).toContain("Extension.make")
  writeFileSync(
    path,
    `
    import { Extension } from "@lapeljs/core"
    import { Effect } from "effect"
    export default Extension.make("Invalid", { name: "Bad", version: "0" }, Effect.void)
  `,
  )
  expect(run(temp.path, [cli, "zip"], 1)).toContain("Invalid Chrome version")
  writeFileSync(
    path,
    `
    import { Extension } from "@lapeljs/core"
    import { Effect } from "effect"
    export default Extension.at(Extension.make("Invalid", { name: "Bad", version: "1" }, Effect.void), 42)
  `,
  )
  expect(run(temp.path, [cli, "inspect"], 1)).toContain("Extension.make")
  expect(readdirSync(temp.path)).toEqual(["extension.ts"])
})

test("a Firefox ZIP follows the selected manifest and leaves Chrome output alone", async () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-target-"))
  run(root, [cli, "create", temp.path])
  const entry = join(temp.path, "extension.ts")
  const starter = readFileSync(entry, "utf8")
  const firefox = ["--target", "firefox"]
  const inspect = (...args: string[]) =>
    JSON.parse(run(root, [cli, "inspect", entry, ...args, "--json"]))
  expect(JSON.parse(run(root, [cli, "inspect", entry, ...firefox, "--json"], 1))).toMatchObject({
    code: "LAPEL_TARGET_UNDECLARED",
    target: "firefox",
    expected: ["chrome"],
  })
  const dual = `
    import * as Chrome from "@lapeljs/core/chrome"
    import * as Firefox from "@lapeljs/core/firefox"
    ${starter.replace('name: "Page Outline"', 'name: "Page Outline", targets: [Chrome.Target(), Firefox.Target({ id: "outline@example.org" })]')}
  `
  writeFileSync(entry, dual)
  const chrome = inspect()
  expect(chrome).toEqual(inspect("--target", "chrome"))
  expect(chrome).toMatchObject({
    target: "chrome",
    manifest: { background: { service_worker: "worker.js" } },
  })
  run(root, [cli, "build", entry])
  const chromeManifest = join(temp.path, "dist", "manifest.json")
  const firefoxManifest = join(temp.path, "dist-firefox", "manifest.json")
  expect(run(root, [cli, "zip", entry, ...firefox], 1)).toContain("Declare dataCollection")
  expect(existsSync(firefoxManifest)).toBe(false)
  run(root, [cli, "build", entry, ...firefox])
  expect(JSON.parse(readFileSync(firefoxManifest, "utf8"))).toEqual(inspect(...firefox).manifest)
  writeFileSync(
    entry,
    dual.replace(
      'id: "outline@example.org"',
      'id: "outline@example.org", dataCollection: {required: ["none"]}',
    ),
  )
  const planned = inspect(...firefox)
  expect(planned).toMatchObject({
    target: "firefox",
    manifest: {
      background: { scripts: ["worker.js"] },
      browser_specific_settings: {
        gecko: { id: "outline@example.org", data_collection_permissions: { required: ["none"] } },
      },
    },
  })
  expect(inspect("--id", "Page/Mark", ...firefox)).toMatchObject({
    target: "firefox",
    definition: "resources.ts",
    implementation: "page.ts",
    missingLayers: ["story", "scene", "play", "toolbar", "browser"],
  })
  const packaged = run(root, [cli, "zip", entry, ...firefox])
    .trim()
    .replace(/^Packaged /, "")
  expect(packaged).toStartWith(join(temp.path, "dist-firefox-"))
  const archive = await new Bun.Archive(readFileSync(packaged)).files()
  expect(await archive.get("manifest.json")?.text()).toBe(readFileSync(firefoxManifest, "utf8"))
  expect(JSON.parse(readFileSync(firefoxManifest, "utf8"))).toEqual(planned.manifest)
  expect(JSON.parse(readFileSync(chromeManifest, "utf8"))).toEqual(chrome.manifest)
  expect(inspect(...firefox).revision).toBe(planned.revision)
}, 20000)

test("Firefox trace uses a separate session without loading the extension", () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-target-"))
  writeFileSync(
    join(temp.path, "extension.ts"),
    'import { writeFileSync } from "node:fs"; writeFileSync("loaded",""); throw Error()',
  )
  expect(
    JSON.parse(run(temp.path, [cli, "trace", "--last", "--target", "firefox", "--json"], 1)),
  ).toMatchObject({
    ok: false,
    code: "LAPEL_SESSION_UNAVAILABLE",
    command: "trace",
    next: "bun lapel dev --target firefox --json",
  })
  expect(readdirSync(temp.path)).toEqual(["extension.ts"])
})

test("inspection distinguishes unsupported requirements from optional omissions", () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-target-"))
  run(root, [cli, "create", temp.path])
  const entry = join(temp.path, "extension.ts")
  const source = `
    import * as Firefox from "@lapeljs/core/firefox"
    ${readFileSync(entry, "utf8")
      .replace(
        'name: "Page Outline"',
        'name: "Page Outline", targets: [Firefox.Target({ id: "outline@example.org" })]',
      )
      .replace("shortcut: { default:", 'shortcut: { chromeos: "Ctrl+Shift+U", default:')}
  `
  writeFileSync(entry, source)
  const inspect = [cli, "inspect", entry, "--target", "firefox"]
  expect(JSON.parse(run(root, [cli, "inspect", entry, "--json"], 1))).toMatchObject({
    code: "LAPEL_TARGET_UNDECLARED",
    target: "chrome",
    expected: ["firefox"],
    next: expect.stringContaining("inspect --target firefox --json"),
  })
  expect(JSON.parse(run(root, [...inspect, "--json"], 1))).toMatchObject({
    target: "firefox",
    code: "LAPEL_TARGET_UNSUPPORTED",
    field: "shortcut.chromeos",
    capability: "chromeosShortcut",
    resource: "mark-page",
  })
  writeFileSync(
    entry,
    source.replace(
      ", shortcut)",
      ", Browser.whenSupported(Browser.Capability.serviceWorker, shortcut))",
    ),
  )
  const omitted = JSON.parse(run(root, [...inspect, "--json"]))
  expect(omitted).toMatchObject({
    target: "firefox",
    scripts: [],
    commands: [],
    permissions: {},
    manifest: { permissions: [] },
    omissions: [
      {
        resource: "mark-page",
        capability: "serviceWorker",
        reason: "firefox does not support serviceWorker",
      },
    ],
  })
  expect(run(root, inspect)).toContain(
    "mark-page  serviceWorker  firefox does not support serviceWorker",
  )
})

test("Safari inspection distinguishes gesture-bound writes from manifest permissions", () => {
  const args = [
    cli,
    "inspect",
    "packages/lapel/test/build/safari/extension.ts",
    "--target",
    "safari",
  ]
  const output = run(root, args)
  expect(output).toContain(
    "Requires a user gesture\n  content  Page/Copy → use → Clipboard/write  Copy.uses.write",
  )
  expect(output).not.toContain("clipboardWrite")
  const graph = JSON.parse(run(root, [...args, "--json"]))
  expect(graph.manifest.permissions).not.toContain("clipboardWrite")
  for (const name of ["copy-menu", "copy-sample"]) {
    expect(graph.nodes).toContainEqual(
      expect.objectContaining({
        id: name,
        uses: [expect.objectContaining({ id: "Page/Copy", transport: "script-injection" })],
      }),
    )
  }
  const page = JSON.parse(run(root, [...args, "--id", "Page/Copy", "--json"]))
  expect(page.callers).toMatchObject([
    { from: "copy-menu", transport: "script-injection" },
    { from: "copy-sample", transport: "script-injection" },
  ])
  expect(graph.bindings).toContainEqual(
    expect.objectContaining({ to: "Clipboard/write", host: "content", requiresUserGesture: true }),
  )
})

function declareSafari(project: string, others = "") {
  run(root, [cli, "create", project])
  const entry = join(project, "extension.ts")
  const starter = readFileSync(entry, "utf8")
  writeFileSync(
    entry,
    `
    import * as Chrome from "@lapeljs/core/chrome"
    import * as Firefox from "@lapeljs/core/firefox"
    import * as Safari from "@lapeljs/core/safari"
    ${starter.replace('name: "Page Outline"', `name: "Page Outline", targets: [${others}Safari.Target()]`)}
  `,
  )
}

test("Safari has independent output, cache, registrations and a matching production archive", async () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-target-"))
  const project = temp.path
  declareSafari(project, 'Chrome.Target(), Firefox.Target({ id: "outline@example.org" }), ')
  const report = (command: string, ...args: string[]) =>
    JSON.parse(run(project, [cli, command, "--target", "safari", ...args, "--json"]))
  expect(readFileSync(join(project, ".gitignore"), "utf8")).toContain("dist-safari/")
  writeFileSync(
    join(project, "lapel.tests.ts"),
    `
    import { Effect } from "effect"
    import { story, scene, play, forTargets } from "@lapeljs/core/testing"
    export default [
      forTargets(["firefox"], story("mark-page", import.meta.url, Effect.die("wrong target"))),
      forTargets(["safari"], story("mark-page", import.meta.url, Effect.void)),
      scene("mark-page", import.meta.url, Effect.void),
      play("mark-page", import.meta.url, Effect.void),
    ]
  `,
  )
  const graph = report("inspect")
  expect(graph).toMatchObject({
    target: "safari",
    manifest: {
      background: { scripts: ["worker.js"], persistent: false },
      browser_specific_settings: { safari: { strict_min_version: "27.0" } },
    },
    tests: [{ layer: "story", targets: ["safari"] }, { layer: "scene" }, { layer: "play" }],
  })
  expect(report("check")).toMatchObject({
    ok: true,
    target: "safari",
    coverage: { missingSafari: [] },
  })
  expect(readdirSync(join(project, ".lapel"))).toEqual(["safari"])
  run(project, [cli, "build", "--target", "safari"])
  const manifest = readFileSync(join(project, "dist-safari", "manifest.json"), "utf8")
  expect(JSON.parse(manifest)).toEqual(graph.manifest)
  const packaged = run(project, [cli, "zip", "--target", "safari"])
    .trim()
    .replace(/^Packaged /, "")
  expect(packaged).toStartWith(join(project, "dist-safari-"))
  const files = await new Bun.Archive(readFileSync(packaged)).files()
  expect(await files.get("manifest.json")?.text()).toBe(manifest)
  expect(existsSync(join(project, "dist-firefox"))).toBe(false)
  expect(existsSync(join(project, "dist"))).toBe(false)
  expect(report("check", "--changed")).toMatchObject({
    revision: graph.revision,
    baseline: graph.revision,
    changed: [],
  })
  for (const layer of ["story", "scene", "play"]) {
    expect(report("test", "--layer", layer, "--id", "mark-page")).toMatchObject({
      ok: true,
      target: "safari",
      layer,
      attempted: 1,
      passed: 1,
    })
  }
  const all = JSON.parse(run(project, [cli, "verify", "--all", "--plan", "--json"]))
  expect(all).toMatchObject({
    ok: true,
    status: "planned",
    targets: ["chrome", "firefox", "safari"],
    results: ["chrome", "firefox", "safari"].map((target) => ({
      target,
      revision: graph.revision,
      checks: { [target]: "not-run" },
      browser: null,
    })),
  })
}, 20000)

test("Safari rejects headless dev before startup and needs a live trace session", () => {
  using temp = mkdtempDisposableSync(join(root, ".lapel-target-"))
  const project = temp.path
  declareSafari(project)
  const failed = (...args: string[]) =>
    JSON.parse(run(project, [cli, ...args, "--target", "safari", "--json"], 1))
  expect(failed("dev", "--headless")).toMatchObject({
    command: "dev",
    ok: false,
    target: "safari",
    status: "blocked",
    code: "LAPEL_SAFARI_HEADLESS",
    next: expect.stringContaining("--target safari"),
  })
  expect(failed("trace", "--last")).toMatchObject({
    command: "trace",
    ok: false,
    target: "safari",
    code: "LAPEL_SESSION_UNAVAILABLE",
    next: expect.stringContaining("--target safari"),
  })
  expect(existsSync(join(project, ".lapel"))).toBe(false)
})

test.if(process.platform !== "darwin")(
  "Safari reports blocked installation outside macOS",
  () => {
    using temp = mkdtempDisposableSync(join(root, ".lapel-target-"))
    const project = temp.path
    declareSafari(project)
    const result = JSON.parse(run(project, [cli, "verify", "--all", "--json"], 1))
    expect(result).toMatchObject({
      status: "blocked",
      ok: false,
      targets: ["safari"],
      results: [
        {
          target: "safari",
          status: "blocked",
          ok: false,
          browser: null,
          receipts: [],
          evidence: [],
          checks: {
            typecheck: "passed",
            build: "passed",
            archive: "passed",
            catalog: "passed",
            safari: "blocked",
            scenarios: "not-run",
          },
          diagnostics: [{ code: "LAPEL_DRIVER_UNAVAILABLE", target: "safari", phase: "safari" }],
        },
      ],
    })
  },
  20000,
)
