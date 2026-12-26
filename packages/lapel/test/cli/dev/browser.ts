import assert from "node:assert/strict"
import { mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Console, Effect, Fiber } from "effect"
import { writeOutput } from "../../../src/build/output.ts"
import { dev, launchBrowser } from "../../../src/cli/dev/index.ts"

using tmp = mkdtempDisposableSync(join(import.meta.dir, "browser-"))
const root = join(tmp.path, "nested/project")
const entry = join(root, "extension.ts")
mkdirSync(join(root, "src"), { recursive: true })
// The output appears inside the watch root through a shorter alias. Its parent is new.
const alias = join(tmp.path, "alias")
symlinkSync(root, alias, "dir")
const outdir = join(alias, "generated/unpacked")
const source = join(root, "src/name.txt")
writeFileSync(entry, "")
writeFileSync(source, "Rejected")

// A workerless extension with an unchanged version must still pick up a new manifest.
const attempts: string[] = []
async function rebuild() {
  const name = readFileSync(source, "utf8")
  attempts.push(name)
  if (!name) throw new Error("Expected a name")
  writeOutput(
    outdir,
    new Map([
      [
        "manifest.json",
        JSON.stringify({
          manifest_version: 3,
          name,
          version: name === "Rejected" ? "invalid" : "1",
          permissions: ["storage"],
        }),
      ],
      ["page.html", "<title>Fixture</title>"],
    ]),
  )
}

await using context = await launchBrowser(true)
const browser = context.browser()
assert.ok(browser)
const session = await browser.newBrowserCDPSession()
const errors: string[] = []
const fiber = Effect.runFork(
  dev({ entry, outdir, rebuild, headless: true }, async () => context).pipe(
    Effect.provideService(Console.Console, {
      ...console,
      error: (message) => errors.push(String(message)),
    }),
  ),
)

async function waitUntil(check: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 5000
  do {
    if (await check()) return
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error(`Never observed ${description}. Builds: ${JSON.stringify(attempts)}`)
}

async function installed() {
  const { extensions } = await session.send("Extensions.getExtensions")
  assert.ok(extensions.length <= 1)
  return extensions[0]
}

try {
  await waitUntil(async () => errors.length > 0, "first manifest rejection")
  assert.match(errors[0] ?? "", /Cannot load extension.*version/i)
  assert.equal(await installed(), undefined)
  // Creating the missing output parent must not cause a second install attempt.
  await Bun.sleep(400)
  assert.deepEqual(attempts, ["Rejected"])
  writeFileSync(source, "Original")
  await waitUntil(async () => (await installed())?.name === "Original", "first install")
  const original = await installed()
  assert.ok(original?.enabled)
  const url = `chrome-extension://${original.id}/page.html`
  const page = await context.newPage()
  await page.goto(url)
  await page.evaluate(() => chrome.storage.local.set({ state: "retained" }))

  writeFileSync(source, "")
  await waitUntil(
    async () => errors.some((error) => error.includes("Build failed")),
    "invalid source",
  )
  assert.deepEqual(await installed(), original)
  assert.equal(await page.evaluate(() => chrome.runtime.getManifest().name), "Original")
  await page.close()

  // A successful build can still produce a manifest that Chrome rejects.
  writeFileSync(source, "Rejected")
  await waitUntil(
    async () => errors.filter((error) => error.includes("Cannot load extension")).length === 2,
    "Chrome rejecting the invalid version",
  )
  assert.deepEqual(await installed(), original)

  writeFileSync(source, "Updated")
  await waitUntil(async () => (await installed())?.name === "Updated", "reloaded extension")
  assert.equal((await installed())?.id, original.id)
  const fresh = await context.newPage()
  await fresh.goto(url)
  assert.deepEqual(await fresh.evaluate(() => chrome.storage.local.get(null)), {
    state: "retained",
  })

  // Wait beyond the debounce interval to detect changes fed back by the output swap.
  await Bun.sleep(400)
  assert.deepEqual(attempts, ["Rejected", "Original", "", "Rejected", "Updated"])
  await context.close()
  await Effect.runPromise(Fiber.join(fiber).pipe(Effect.timeout("3 seconds")))
  console.log(
    `Chrome ${browser.version()} recovered from build and manifest errors and retained local storage`,
  )
} finally {
  await Effect.runPromise(Fiber.interrupt(fiber))
}
