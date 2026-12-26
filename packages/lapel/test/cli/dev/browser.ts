import assert from "node:assert/strict"
import { mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Console, Effect, Fiber } from "effect"
import { writeOutput } from "../../../src/build/output.ts"
import { requestChrome, sessionStatus } from "../../../src/cli/dev/client.ts"
import { dev, launchBrowser } from "../../../src/cli/dev/index.ts"
import { Diagnostic } from "../../../src/cli/protocol.ts"
import { sourceRevision } from "../../../src/cli/revision.ts"

using tmp = mkdtempDisposableSync(join(import.meta.dir, "browser-"))
const root = join(tmp.path, "nested/project")
const entry = join(root, "extension.ts")
mkdirSync(join(root, "src"), { recursive: true })
// The output appears inside the watch root through a shorter alias. Its parent is new.
const alias = join(tmp.path, "alias")
symlinkSync(root, alias, "dir")
const outdir = join(alias, "generated/unpacked")
const source = join(root, "src/name.txt")
const dependency = join(tmp.path, "dependency.ts")
writeFileSync(dependency, "export const code = 1")
writeFileSync(entry, 'import "../../dependency.ts"')
writeFileSync(
  join(root, "lapel.tests.ts"),
  `
  import {writeFileSync,unlinkSync} from "node:fs"
  import {join} from "node:path"
  writeFileSync(join(import.meta.dir,".started"),"")
  while (!(await Bun.file(join(import.meta.dir,".continue")).exists())) await Bun.sleep(10)
  unlinkSync(join(import.meta.dir,".started"))
  unlinkSync(join(import.meta.dir,".continue"))
  export default [{id:"Check",layer:"chrome",source:import.meta.url,fixture:{
    html:"<p>Fixture</p>",click:"#check",expect:{selector:"#check",text:"Updated"}
  }}]
`,
)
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
          action: { default_popup: "popup.html" },
          content_scripts: [{ matches: ["https://page.fixture.test/*"], js: ["page.js"] }],
        }),
      ],
      ["page.html", "<title>Fixture</title>"],
      ["popup.html", '<button id="check" disabled>Check</button><script src="popup.js"></script>'],
      [
        "popup.js",
        `document.querySelector("#check").onclick = event => {event.target.textContent = ${JSON.stringify(name)}};document.querySelector("#check").disabled=false`,
      ],
      ["page.js", `document.documentElement.dataset.extensionName = ${JSON.stringify(name)}`],
    ]),
  )
}

await using context = await launchBrowser(true)
const browser = context.browser()
assert.ok(browser)
const session = await browser.newBrowserCDPSession()
const errors: string[] = []
let readable = true
const fiber = Effect.runFork(
  dev(
    {
      entry,
      outdir,
      rebuild,
      headless: true,
      readRevision(entry, outdir) {
        if (!readable) throw new Error("Transient file race")
        return sourceRevision(entry, outdir)
      },
    },
    async () => context,
  ).pipe(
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
  const initial = await sessionStatus(entry)
  assert.ok(initial?.loaded)
  assert.equal(initial.loaded, initial.source)
  assert.match(initial.artifactSha256 ?? "", /^[a-f0-9]{64}$/)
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
  const failed = await sessionStatus(entry)
  assert.ok(failed?.stale)
  assert.equal(failed.loaded, initial.loaded)
  assert.equal(failed.built, initial.loaded)
  assert.notEqual(failed.source, initial.loaded)
  await page.close()

  // A successful build can still produce a manifest that Chrome rejects.
  writeFileSync(source, "Rejected")
  await waitUntil(
    async () => errors.filter((error) => error.includes("Cannot load extension")).length === 2,
    "Chrome rejecting the invalid version",
  )
  assert.deepEqual(await installed(), original)

  const rejected = await sessionStatus(entry)
  assert.ok(rejected?.stale)
  assert.equal(rejected.built, rejected.source)
  assert.equal(rejected.loaded, initial.loaded)
  assert.equal(rejected.artifactSha256, initial.artifactSha256)
  assert.notEqual(rejected.loaded, rejected.built)
  await assert.rejects(
    requestChrome(entry, initial.loaded, "Check"),
    (cause: unknown) => cause instanceof Diagnostic && cause.fields.code === "LAPEL_SESSION_STALE",
  )
  assert.equal((await Bun.file(join(outdir, "manifest.json")).json()).name, "Original")
  // Force Chrome to read fresh popup and content files after the rejection.
  const probe = await context.newPage()
  await probe.goto(`chrome-extension://${original.id}/popup.html`)
  await probe.locator("#check").click()
  assert.equal(await probe.locator("#check").textContent(), "Original")
  await probe.route("**/*", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Page</title>" }),
  )
  await probe.goto("https://page.fixture.test/")
  await probe.waitForSelector('html[data-extension-name="Original"]', {
    state: "attached",
    timeout: 2000,
  })
  await probe.close()

  writeFileSync(source, "Original")
  await waitUntil(async () => {
    const state = await sessionStatus(entry)
    return !!state && !state.stale && state.loaded === initial.loaded
  }, "recovery after reverting to the last good source")
  writeFileSync(source, "Updated")
  await waitUntil(async () => (await installed())?.name === "Updated", "reloaded extension")
  assert.equal((await installed())?.id, original.id)
  const fresh = await context.newPage()
  await fresh.goto(url)
  assert.deepEqual(await fresh.evaluate(() => chrome.storage.local.get(null)), {
    state: "retained",
  })

  await fresh.close()
  // Wait beyond the polling interval to detect changes fed back by the output swap.
  await Bun.sleep(400)
  assert.deepEqual(attempts, ["Rejected", "Original", "", "Rejected", "Original", "Updated"])
  const updated = await sessionStatus(entry)
  assert.ok(updated?.loaded)
  assert.equal(updated.stale, false)
  assert.notEqual(updated.artifactSha256, initial.artifactSha256)
  const run = requestChrome(entry, updated.loaded, "Check")
  await waitUntil(() => Bun.file(join(root, ".started")).exists(), "registered test beginning")
  await assert.rejects(
    requestChrome(entry, updated.loaded, "Check"),
    (cause: unknown) => cause instanceof Diagnostic && cause.fields.code === "LAPEL_SESSION_BUSY",
  )
  writeFileSync(dependency, "export const code = 2")
  writeFileSync(join(root, ".continue"), "")
  const receipt = await run
  assert.equal(receipt.passed, 1, JSON.stringify(receipt))
  assert.equal(receipt.stale, true)
  await waitUntil(async () => {
    const next = await sessionStatus(entry)
    return !!next && !next.stale && next.loaded !== updated.loaded
  }, "reload after an edit to an imported file outside the root")
  assert.equal((await installed())?.id, original.id)
  const previous = await sessionStatus(entry)
  assert.ok(previous?.loaded)
  const builds = attempts.length
  const uncertain = requestChrome(entry, previous.loaded, "Check")
  await waitUntil(
    () => Bun.file(join(root, ".started")).exists(),
    "second registered test beginning",
  )
  readable = false
  writeFileSync(join(root, ".continue"), "")
  const completed = await uncertain
  assert.equal(completed.passed, 1)
  assert.equal(completed.stale, true)
  assert.deepEqual(await sessionStatus(entry), { ...previous, stale: true })
  assert.equal((await installed())?.id, original.id)
  readable = true
  await waitUntil(
    async () => attempts.length > builds && (await sessionStatus(entry))?.stale === false,
    "same revision after a transient read error",
  )
  assert.deepEqual(await sessionStatus(entry), previous)
  await context.close()
  await Effect.runPromise(Fiber.join(fiber).pipe(Effect.timeout("3 seconds")))
  assert.equal(await sessionStatus(entry), null)
  console.log(
    `Chrome ${browser.version()} recovered from build and manifest errors and retained local storage`,
  )
} finally {
  await Effect.runPromise(Fiber.interrupt(fiber))
}
