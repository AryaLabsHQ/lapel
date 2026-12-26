import {
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { readOutput } from "../build/output.ts"
import { launchBrowser } from "./dev/browser.ts"
import { Diagnostic } from "./protocol.ts"
import { validatedCatalog } from "./report.ts"
import { digest, sourceRevision } from "./revision.ts"
import { runChrome, runTests, type TestReceipt } from "./tests.ts"

const nextStep = {
  typecheck:
    "Install the project's TypeScript and run tsc --noEmit --noCheck false -p tsconfig.json.",
  build: "Run lapel zip with a fresh --outdir to inspect the production build.",
  archive: "Check that the ZIP contains the complete build and a root manifest.",
  catalog: "Check the registrations in lapel.tests.ts.",
  chrome: "Install the Playwright Chromium binary and check the production manifest.",
  scenarios: "Run the affected id and layer with lapel test.",
}
type Check = keyof typeof nextStep
type Outcome =
  "not-run" | "incomplete" | "passed" | "failed" | "skipped-no-config" | "skipped-no-scenarios"

// Do not forward project output (including tsc source excerpts) to the machine report.
async function run(cwd: string, args: string[], fileList?: string) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd,
    stdout: fileList ? Bun.file(fileList) : "ignore",
    timeout: 30_000,
    killSignal: "SIGKILL",
    stderr: "ignore",
  })
  const status = await child.exited
  if (child.signalCode === "SIGKILL") {
    const phase = fileList ? "typecheck" : "build"
    throw new Diagnostic({
      code: "VerifyInterrupted",
      phase,
      message: `The ${phase} process was killed or exceeded the 30-second limit.`,
      next: nextStep[phase],
    })
  }
  if (status !== 0) throw new Error("Command failed")
}

// Inspect uses project-relative, canonical paths. TypeScript can list relative
// paths, absolute paths, or aliases of the same files.
function compilerProgram(fileList: string, cwd: string) {
  const root = realpathSync(cwd)
  const files = new Set(
    readFileSync(fileList, "utf8")
      .split(/\r?\n/)
      .map((file) => resolve(root, file)),
  )
  return (entries: readonly string[]) => {
    const missing = new Map<string, string>()
    for (const source of entries) {
      const path = realpathSync(resolve(root, source))
      if (!files.has(path)) missing.set(path, source)
    }
    if (!missing.size) return
    for (const file of files) {
      try {
        missing.delete(realpathSync.native(file))
      } catch {
        // Compiler output can also contain non-path lines, such as statistics.
      }
      if (!missing.size) return
    }
    const [source, ...related] = missing.values()
    if (source)
      throw new Diagnostic({
        code: "VerifyEntryExcluded",
        phase: "typecheck",
        source,
        ...(related.length && { related }),
        message: "TypeScript did not include all extension entry files in its program.",
        next: 'Add the missing entries to the adjacent tsconfig.json using "files" or "include". Project references alone do not check them.',
      })
  }
}

async function extract(scratch: string, outdir: string, unpacked: string) {
  const archives = readdirSync(scratch).filter((name) => name.endsWith(".zip"))
  const [name] = archives
  if (!name || archives.length !== 1) throw new Error("Expected exactly one ZIP")
  const bytes = readFileSync(join(scratch, name))
  const sha256 = digest(bytes)
  const files = await new Bun.Archive(bytes).files()
  const built = readOutput(outdir)
  if (
    name !== `bundle-${sha256.slice(0, 12)}.zip` ||
    !files.has("manifest.json") ||
    files.size !== built.size
  )
    throw new Error("Unexpected package")
  // Only use paths from the freshly inventoried build, and install the bytes from the ZIP.
  for (const [path, expected] of built) {
    const file = files.get(path)
    if (!file) throw new Error("Missing file")
    const contents = Buffer.from(await file.arrayBuffer())
    if (!contents.equals(expected)) throw new Error("File differs from production build")
    const target = join(unpacked, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, contents, { flag: "wx" })
  }
  return { sha256, bytes: bytes.length, files: files.size }
}

export async function verify(entry: string) {
  const root = dirname(entry)
  const revision = sourceRevision(entry)
  const checks: Record<Check, Outcome> = {
    typecheck: "not-run",
    build: "not-run",
    archive: "not-run",
    catalog: "not-run",
    chrome: "not-run",
    scenarios: "not-run",
  }
  const diagnostics: Diagnostic["fields"][] = []
  const receipts: TestReceipt[] = []
  let artifact: Awaited<ReturnType<typeof extract>> | null = null
  let phase: Check = "typecheck"
  let stale = false
  using scratch = mkdtempDisposableSync(join(tmpdir(), "lapel-verify-"))
  const outdir = join(scratch.path, "bundle")
  const unpacked = join(scratch.path, "unpacked")
  try {
    let requireEntries: ReturnType<typeof compilerProgram> | undefined
    const config = join(root, "tsconfig.json")
    if (lstatSync(config, { throwIfNoEntry: false })) {
      const pkg = createRequire(entry).resolve("typescript/package.json")
      // Redirect even a composite project's incremental cache away from the source tree.
      const fileList = join(scratch.path, "files.txt")
      await run(
        root,
        [
          join(dirname(pkg), "bin/tsc"),
          "--noEmit",
          "--noCheck",
          "false",
          "--listFiles",
          "--pretty",
          "false",
          "--project",
          config,
          "--incremental",
          "--tsBuildInfoFile",
          join(scratch.path, "verify.tsbuildinfo"),
        ],
        fileList,
      )
      requireEntries = compilerProgram(fileList, root)
      requireEntries([basename(entry)])
      // The planner also discovers browser entries referenced only by strings.
      checks.typecheck = "incomplete"
    } else checks.typecheck = "skipped-no-config"

    phase = "build"
    await run(root, [join(import.meta.dir, "lapel.ts"), "zip", entry, "--outdir", outdir])
    checks.build = "passed"
    phase = "archive"
    artifact = await extract(scratch.path, outdir, unpacked)
    checks.archive = "passed"
    phase = "catalog"
    const catalog = await validatedCatalog(entry)
    stale = catalog.revision !== revision
    if (stale) throw new Error("Catalog revision mismatch")
    checks.catalog = "passed"
    if (requireEntries) {
      phase = "typecheck"
      requireEntries(catalog.browserEntries.filter((source) => /\.[cm]?tsx?$/i.test(source)))
      checks.typecheck = "passed"
    }

    phase = "chrome"
    await using context = await launchBrowser(true)
    const browser = context.browser()
    if (!browser) throw new Error("Chrome closed")
    const session = await browser.newBrowserCDPSession()
    const { id: extensionId } = await session.send("Extensions.loadUnpacked", { path: unpacked })
    const { extensions } = await session.send("Extensions.getExtensions")
    if (!extensions.some((ext) => ext.enabled && ext.id === extensionId)) {
      throw new Error("Extension not enabled")
    }
    checks.chrome = "passed"

    phase = "scenarios"
    // Each runner executes the whole group. Count registrations to catch missing cases.
    const groups = Map.groupBy(catalog.tests, ({ id, layer }) => JSON.stringify([id, layer]))
    for (const group of groups.values()) {
      const first = group[0]
      if (!first) throw new Error("Empty test group")
      const { id, layer } = first
      const receipt =
        layer === "chrome"
          ? await runChrome({ entry, context, extensionId, revision, id })
          : await runTests({ entry, revision, id, layer })
      receipts.push(receipt)
      if (
        receipt.failed ||
        receipt.stale ||
        receipt.attempted !== group.length ||
        receipt.passed !== receipt.attempted
      ) {
        diagnostics.push({
          code: "VerifyScenarioFailed",
          phase,
          resource: id,
          message: `The ${layer} scenario group did not pass.`,
          next: nextStep.scenarios,
        })
      }
    }
    checks.scenarios = !groups.size
      ? "skipped-no-scenarios"
      : diagnostics.length
        ? "failed"
        : "passed"
  } catch (error) {
    checks[phase] = "failed"
    diagnostics.push(
      error instanceof Diagnostic
        ? error.fields
        : {
            code: "VerifyFailed",
            phase,
            message: `Clean verification failed during ${phase}.`,
            next: nextStep[phase],
          },
    )
  }
  try {
    stale ||= sourceRevision(entry) !== revision
  } catch {
    // Preserve completed checks and receipts even when an edit interrupts the final scan.
    stale = true
  }
  if (stale) {
    diagnostics.push({
      code: "VerifyStale",
      phase: "verify",
      message: "Sources changed or became unreadable during verification.",
      next: "Run lapel verify --clean on a stable revision.",
    })
  }
  return {
    ok: !diagnostics.length,
    clean: true,
    revision,
    stale,
    checks,
    artifact,
    receipts: stale ? receipts.map((receipt) => ({ ...receipt, stale: true })) : receipts,
    diagnostics,
  }
}
