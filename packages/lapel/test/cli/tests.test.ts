import { expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { runFixtures, runTests, testRefs } from "../../src/cli/tests.ts"

function project() {
  const scratch = join(import.meta.dir, "../../../../.lapel")
  mkdirSync(scratch, { recursive: true })
  const tmp = mkdtempDisposableSync(join(scratch, "layers-"))
  const entry = join(tmp.path, "extension.ts")
  const catalog = join(tmp.path, "lapel.tests.ts")
  return {
    path: tmp.path,
    [Symbol.dispose]: () => tmp[Symbol.dispose](),
    entry,
    register: (source: string) => writeFileSync(catalog, source),
    run: (layer: string) => runTests({ entry, id: "Page/Mark", revision: "current", layer }),
  }
}

test("discovery doesn't run cases and dispatch reports only attempts in the selected layer", async () => {
  using p = project()
  expect(await testRefs(p.entry)).toEqual([])
  p.register(`
    import {Effect} from "effect"
    import {play,story,scene} from "@lapeljs/core/testing"
    const id="Page/Mark"
    import {writeFileSync} from "node:fs"
    const ok=Effect.sync(()=>writeFileSync(import.meta.dir+"/ran",""))
    const defect=Effect.die(new Error("private-cause"))
    const fail=Effect.fail("private-message")
    export default [
      play(id,import.meta.url,defect),
      story(id,import.meta.url,ok),
      scene(id,import.meta.url,fail),
      play(id,import.meta.url,ok),
      play("Other",import.meta.url,fail),
    ]
  `)
  expect(await testRefs(p.entry)).toEqual(
    ["play", "story", "scene", "play", "play"].map((layer, i) => ({
      file: "lapel.tests.ts",
      id: i === 4 ? "Other" : "Page/Mark",
      layer,
    })),
  )
  expect(existsSync(join(p.path, "ran"))).toBe(false)
  expect(await p.run("story")).toMatchObject({ layer: "story", attempted: 1, passed: 1, failed: 0 })
  expect(existsSync(join(p.path, "ran"))).toBe(true)
  expect(await p.run("scene")).toMatchObject({ layer: "scene", attempted: 1, passed: 0, failed: 1 })
  const play = await p.run("play")
  expect(play).toMatchObject({
    id: "Page/Mark",
    revision: "current",
    layer: "play",
    attempted: 2,
    passed: 1,
    failed: 1,
    failedCases: [1],
    stale: false,
  })
  expect(JSON.stringify(play)).not.toContain("private")
  await expect(p.run("chrome")).rejects.toMatchObject({ fields: { phase: "dev" } })
})

test("portable toolbar fixtures respect target selectors and legacy Chrome fixtures stay separate", async () => {
  using p = project()
  p.register(`
    import {chrome,toolbar,forTargets} from "@lapeljs/core/testing"
    const id="Panel/Copy"
    const fixture = html => ({html,click:"button",expect:{selector:"pre",text:"ok"}})
    export default [
      toolbar(id,import.meta.url,fixture("shared")),
      forTargets(["firefox"],toolbar(id,import.meta.url,fixture("firefox"))),
      chrome(id,import.meta.url,fixture("legacy")),
    ]
  `)
  const run = async (target: "chrome" | "firefox", layer: string) => {
    const selected: string[] = []
    await runFixtures(
      { entry: p.entry, revision: "current", id: "Panel/Copy", target, layer },
      async (fixture) => {
        selected.push(fixture.html)
        return { passed: true, stale: false, attempts: 0 }
      },
    )
    return selected
  }
  expect(await run("chrome", "toolbar")).toEqual(["shared"])
  expect(await run("firefox", "toolbar")).toEqual(["shared", "firefox"])
  expect(await run("chrome", "chrome")).toEqual(["legacy"])
  await expect(run("firefox", "chrome")).rejects.toMatchObject({
    fields: { code: "NoMatchingTests" },
  })
})

test("no matches, malformed fixtures, and non-Effect cases fail closed", async () => {
  using p = project()
  await expect(p.run("story")).rejects.toMatchObject({ fields: { code: "NoMatchingTests" } })
  const id = "Page/Mark"
  for (const item of [
    '{layer:"chrome", run:Effect.void}',
    '{layer:"chrome", fixture:{html:"<p>",click:"button", expect:{selector:"pre",text:""}}}',
    '{layer:"story", run:()=>true}',
    '{layer:"story", run:Effect.void, targets:[]}',
    '{layer:"play", run:Effect.void, targets:["unknown"]}',
    '{layer:"scene", run:Effect.void, targets:["chrome","chrome"]}',
    '{layer:"chrome", targets:["firefox"], fixture:{html:"<p>",click:"button", expect:{selector:"pre",text:"ok"}}}',
    '{layer:"play", run:Effect.void, source:import.meta.resolve("../../package.json")}',
  ]) {
    p.register(`import {Effect} from "effect"
      export default [{id:"${id}",source:import.meta.url,...${item}}]`)
    await expect(testRefs(p.entry)).rejects.toMatchObject({
      fields: { code: "InvalidTestCatalog" },
    })
  }
})

test.each([
  ["scene", { ok: false, code: "NoMatchingTests" }],
  ["story", { ok: false, stale: true, passed: 1 }],
  ["play", { ok: false, stale: false, failed: 1 }],
  ["story", { ok: true, stale: false, passed: 1 }],
] as const)("the CLI isolates logs and reports %s as %j", (layer, expected) => {
  using p = project()
  cpSync(join(import.meta.dir, "../../src/cli/starter"), p.path, { recursive: true })
  p.register(`
    import {Effect} from "effect"
    import {story,play} from "@lapeljs/core/testing"
    import {writeFileSync} from "node:fs"
    console.log("private-title")
    console.error("private-value")
    export default [
      story("Page/Mark",import.meta.url,Effect.sync(()=>writeFileSync(import.meta.dir+"/edit.ts",""))),
      play("Page/Mark",import.meta.url,Effect.fail("private-cause")),
    ]
  `)
  if (expected.ok) writeFileSync(join(p.path, "edit.ts"), "")
  const child = Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "../../src/cli/lapel.ts"),
      "test",
      "--json",
      "--layer",
      layer,
      "--id",
      "Page/Mark",
    ],
    { cwd: p.path },
  )
  expect(child.exitCode).toBe(expected.ok ? 0 : 1)
  expect(child.stderr.toString()).toBe("")
  expect(child.stdout.toString()).not.toContain("private")
  expect(JSON.parse(child.stdout.toString())).toMatchObject(expected)
})
