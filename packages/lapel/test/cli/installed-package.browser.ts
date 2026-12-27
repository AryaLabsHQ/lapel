import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { existsSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { zipSync } from "fflate"
import { launchBrowser } from "../../src/cli/dev/browser.ts"
import { installedPackage } from "../../src/cli/installed-package.ts"
import { digest } from "../../src/cli/revision.ts"

// Run inside the disposable Chromium image with --network none.
assert.equal(process.platform, "linux")
assert(existsSync("/.dockerenv"))
assert.deepEqual(Object.keys(networkInterfaces()), ["lo"])

const fixture = { network: "offline", origins: ["https://example.test"] } as const
const settings = { pending: [{ value: false, revision: 1 }] }
function files(
  name: string,
  value: string,
  {
    key,
    version = "1.0",
    navigation = true,
  }: { key?: string; version?: string; navigation?: boolean } = {},
) {
  return {
    "manifest.json": Buffer.from(
      JSON.stringify({
        manifest_version: 3,
        name: "Installed",
        version,
        permissions: ["storage", "webNavigation"],
        key,
        background: { service_worker: name, type: value === "new" ? "module" : undefined },
      }),
    ),
    [name]: Buffer.from(`
      ${navigation ? "chrome.webNavigation.onCommitted.addListener(() => {})" : ""}
      chrome.runtime.onInstalled.addListener(({ reason, previousVersion }) => {
        chrome.storage.session.set({ installed: { reason, previousVersion } })
      })
      chrome.runtime.onMessage.addListener((_, sender, reply) => { reply("${value} · 日本語 🐦") })
    `),
  }
}

using scratch = mkdtempDisposableSync(join(tmpdir(), "lapel-fixture-"))
const archive = join(scratch.path, "previous.zip")
const current = join(scratch.path, "bundle")
for (const [file, bytes] of Object.entries(files("worker.js", "new"))) {
  await Bun.write(join(current, file), bytes)
}
process.env.LAPEL_PREVIOUS_ZIP = archive
for (const file of ["worker.js", "background.js", undefined]) {
  const bytes = file && zipSync({ ...files(file, "old"), "stale.js": Buffer.from("void 0") })
  if (bytes) writeFileSync(archive, bytes)
  await using context = await launchBrowser(true)
  await context.route(/^https?:/, (route) =>
    route.request().url() === "https://example.test/"
      ? route.fulfill({ contentType: "text/html", body: "fixture" })
      : route.abort(),
  )
  const page = await context.newPage()
  await using extension = await installedPackage(context, current, {
    ...fixture,
    ...(bytes && { previous: { sha256: digest(bytes) } }),
  })
  const id = extension.id
  const root = extension.root
  const document = `chrome-extension://${id}/manifest.json`
  const ask = () => page.evaluate(() => chrome.runtime.sendMessage("version"))
  await assert.rejects(extension.expectSameId())
  assert.equal(extension.previous, !!file)
  if (file) {
    await page.goto(document)
    assert.equal(await ask(), "old · 日本語 🐦")
    await page.evaluate((values) => chrome.storage.local.set(values), settings)
    await page.goto("about:blank")
    await extension.upgrade()
    await extension.expectSameId()
    assert.equal(extension.previous, false)
    assert.equal(extension.id, id)
    assert.equal(extension.root, root)
    assert(!existsSync(join(root, "stale.js")))
  }
  await assert.rejects(extension.upgrade())
  await page.goto(document)
  assert.equal(await ask(), "new · 日本語 🐦")
  assert.deepEqual(await page.evaluate(() => chrome.storage.local.get(null)), file ? settings : {})
  await assert.rejects(extension.expectRunning())
  await extension.terminate()
  await assert.rejects(extension.expectRunning())
  await extension.beforeTrigger()
  await page.goto("https://example.test/")
  await extension.expectRunning()

  // A reply proves the worker restarted before the intended navigation,
  // regardless of how long Chromium takes to deliver the unrelated message.
  await page.goto(document)
  await extension.terminate()
  assert.equal(await ask(), "new · 日本語 🐦")
  await assert.rejects(extension.beforeTrigger(), /Worker woke before its trigger/)
  await assert.rejects(extension.expectRunning())
  await context.close()
  console.log(file ? `Same-version upgrade from ${file} passed` : "Fresh installation passed")
}

{
  const previous = zipSync(files("background.js", "earlier", { version: "0.9" }))
  writeFileSync(archive, previous)
  await using context = await launchBrowser(true)
  await using extension = await installedPackage(context, current, {
    ...fixture,
    previous: { sha256: digest(previous) },
  })
  const page = await context.newPage()
  const document = `chrome-extension://${extension.id}/manifest.json`
  const installed = async () => {
    await page.goto(document)
    const event = await page.waitForFunction(
      async () => (await chrome.storage.session.get("installed")).installed,
      undefined,
      { timeout: 3000 },
    )
    return event.jsonValue()
  }
  assert.deepEqual(await installed(), { reason: "install" })
  await page.goto("about:blank")
  await extension.upgrade()
  await extension.expectSameId()
  assert.deepEqual(await installed(), { reason: "update", previousVersion: "0.9" })
  console.log("Version change delivered onInstalled update with previous version")
  await context.close()
}

{
  const silent = join(scratch.path, "silent")
  for (const [file, bytes] of Object.entries(files("worker.js", "new", { navigation: false }))) {
    await Bun.write(join(silent, file), bytes)
  }
  await using context = await launchBrowser(true)
  await using extension = await installedPackage(context, silent, fixture)
  const page = await context.newPage()
  await page.route("https://example.test/", (route) =>
    route.fulfill({ contentType: "text/html", body: "fixture" }),
  )
  await extension.terminate()
  await extension.beforeTrigger()
  await page.goto("https://example.test/")
  await assert.rejects(extension.expectRunning(), /Could not confirm extension worker transition/)
  await context.close()
  console.log("Navigation without a wake rejected")
}

// A manifest key can change Chrome's ID even though the install path is identical.
const key = generateKeyPairSync("ed25519")
  .publicKey.export({ type: "spki", format: "der" })
  .toString("base64")
const foreign = zipSync(files("worker.js", "foreign", { key }))
writeFileSync(archive, foreign)
await using context = await launchBrowser(true)
await using extension = await installedPackage(context, current, {
  ...fixture,
  previous: { sha256: digest(foreign) },
})
await assert.rejects(extension.upgrade(), /Extension ID changed/)
await assert.rejects(extension.expectSameId())
await context.close()
console.log("Changed extension ID rejected")
