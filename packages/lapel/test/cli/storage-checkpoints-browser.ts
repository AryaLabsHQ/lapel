import assert from "node:assert/strict"
import { mkdtempDisposableSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import { storageCheckpoints } from "../../src/cli/storage-checkpoints.ts"

// Synthetic, local, workerless MV3 extension. Only the manifest document is needed.
using fixture = mkdtempDisposableSync(join(tmpdir(), "lapel-checkpoints-"))
writeFileSync(
  join(fixture.path, "manifest.json"),
  JSON.stringify({
    manifest_version: 3,
    name: "Storage observer",
    version: "1",
    permissions: ["storage"],
  }),
)
await using context = await launchBrowser(true)
await context.route(/^https?:/, (route) => route.abort())
const browser = context.browser()
assert.ok(browser)
const session = await browser.newBrowserCDPSession()
const { id } = await session.send("Extensions.loadUnpacked", { path: fixture.path })
await session.detach()
const origin = `chrome-extension://${id}/manifest.json`
await using writer = await context.newPage()
await writer.goto(origin)
const pages = context.pages().length
const failed = { message: "Extension storage expectation failed" }

{
  await using storage = await storageCheckpoints(context, id)
  const snapshot = (token: number, ...keys: string[]) =>
    storage.step({ op: "storage.checkpoint", keys, token })
  const unchanged = (token: number, millis = 0) =>
    storage.step({ op: "storage.expectUnchanged", token, millis })
  const raw = (path: (string | number)[], expected: string | number | null) =>
    storage.step({ op: "storage.expectRaw", key: "private.key", path, expected })

  const seeded = await storage.step({
    op: "storage.seed",
    values: {
      "private.key": { entries: [{ id: 4, value: null }], "0": "object" },
      flag: false,
      stable: [1, 2],
      Versioned: { version: 2, value: { title: "halfway", enabled: true } },
      Malformed: { version: 2, value: { title: "halfway" }, extra: 3 },
    },
  })
  assert.equal(seeded, false)
  await storage.step({
    op: "storage.expectRaw",
    key: "private.key",
    path: [],
    expected: { "0": "object", entries: [{ value: null, id: 4 }] },
  })
  assert.equal(await raw(["entries", "length"], 1), false)
  await raw(["entries", 0, "value"], null)
  await raw(["0"], "object")
  await storage.step({
    op: "storage.expect",
    key: "Versioned",
    record: { version: 2, value: { enabled: true, title: "halfway" } },
  })
  const fields = {
    op: "storage.expectFields",
    key: "Versioned",
    version: 2,
    fields: { title: "half" },
    contains: ["title"],
  } as const
  assert.equal(await storage.step(fields), false)
  await assert.rejects(snapshot(1, "private.key", "missing"), failed)
  await snapshot(1, "private.key", "flag")
  await assert.rejects(snapshot(1, "stable"), failed)
  await assert.rejects(unchanged(2), failed)
  assert.equal(await snapshot(2, "stable"), false)

  // Restore the previous value between operations, before starting the dwell.
  await writer.evaluate(async () => {
    await chrome.storage.local.remove("flag")
    await chrome.storage.local.set({ flag: false })
  })
  await assert.rejects(unchanged(1), failed)
  await snapshot(3, "flag")
  await snapshot(4, "private.key")
  await storage.baseline()
  await storage.beforeUpgrade()
  assert.equal(context.pages().length, pages)
  await assert.rejects(unchanged(2), /No active storage observer/)
  await assert.rejects(storage.baseline(), /No active storage observer/)
  // Simulate a persistent write while the monitor is detached. No listener
  // can see this write, so detecting it requires comparison across the gap.
  await writer.evaluate(() => chrome.storage.local.set({ flag: true }))
  await storage.afterUpgrade()
  assert.equal(
    await storage.step({ op: "storage.expectRaw", key: "flag", path: [], expected: true }),
    false,
  )
  await assert.rejects(unchanged(3), failed)
  await assert.rejects(unchanged(1), failed)
  await unchanged(4)
  await assert.rejects(storage.afterUpgrade(), /No pending storage upgrade/)

  const started = performance.now()
  assert.equal(await unchanged(2, 75), false)
  assert.ok(performance.now() - started >= 75)
  await Promise.all([
    assert.rejects(unchanged(2, 180), failed),
    Bun.sleep(40).then(() =>
      writer.evaluate(async () => {
        await chrome.storage.local.set({ stable: [2, 1] })
        await chrome.storage.local.set({ stable: [1, 2] })
      }),
    ),
  ])

  // Changes to siblings or a matching substring aren't new assertion outcomes.
  await storage.baseline()
  assert.equal(await storage.step(fields), false)
  await writer.evaluate(() =>
    chrome.storage.local.set({
      "private.key": { entries: [{ id: 4, value: null }, { id: 8 }], "0": "object" },
      Versioned: { version: 2, value: { title: "halfway home", enabled: false } },
    }),
  )
  const exact = {
    op: "storage.expect",
    key: "Versioned",
    record: { version: 2, value: { enabled: false, title: "halfway home" } },
  } as const
  assert.equal(await raw(["entries", 0, "id"], 4), false)
  assert.equal(await raw(["entries", 1, "id"], 8), true)
  assert.equal(await raw(["entries", "length"], 2), true)
  assert.equal(await storage.step(fields), false)
  assert.equal(await storage.step({ ...fields, fields: { title: "home" } }), true)
  assert.equal(await storage.step(exact), true)
  await storage.baseline()
  assert.equal(await storage.step(exact), false)
  assert.equal(await raw(["entries", "length"], 2), false)

  // A value may materialize asynchronously. Exact comparisons must reject
  // extra and missing fields, inherited properties and coerced path segments.
  const [appeared] = await Promise.all([
    storage.step({ op: "storage.expectRaw", key: "delayed", path: [], expected: "ready" }),
    Bun.sleep(45).then(() => writer.evaluate(() => chrome.storage.local.set({ delayed: "ready" }))),
    assert.rejects(raw(["entries", "0", "id"], 4), failed),
    assert.rejects(raw([0], "object"), failed),
    assert.rejects(raw(["missing"], null), failed),
    assert.rejects(raw(["entries", 0, "id"], "4"), failed),
    assert.rejects(storage.step({ ...fields, version: 1 }), failed),
    assert.rejects(storage.step({ ...fields, contains: [] }), failed),
    assert.rejects(storage.step({ ...fields, key: "Malformed" }), failed),
    assert.rejects(
      storage.step({
        op: "storage.expectRaw",
        key: "private.key",
        path: ["entries", 0],
        expected: { id: 4, value: null, ["__proto__"]: "must not be dropped" },
      }),
      failed,
    ),
    assert.rejects(
      storage.step({
        op: "storage.expectRaw",
        key: "private.key",
        path: ["__proto__"],
        expected: {},
      }),
      failed,
    ),
    assert.rejects(
      storage.step({
        op: "storage.expectRaw",
        key: "private.key",
        path: ["entries", 0],
        expected: { id: 4 },
      }),
      failed,
    ),
  ])
  assert.equal(appeared, true)
}
assert.equal(context.pages().length, pages)
await using other = await storageCheckpoints(context, id)
await assert.rejects(other.step({ op: "storage.expectUnchanged", token: 1, millis: 0 }), failed)
