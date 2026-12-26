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
import { isDeepStrictEqual } from "node:util"
import { readOutput } from "../build/output.ts"
import type { TargetName } from "../target.ts"
import { type BrowserSession, needsNative, openBrowser } from "./browser-driver.ts"
import {
  changePlan,
  cleanPlan,
  loadInspection,
  resolveBase,
  saveBaseline,
  type VerificationPlan,
} from "./change-select.ts"
import { assess, receiptGrade, receiptStatus, requirements, type Status } from "./proof.ts"
import { Diagnostic, firefoxNativeSetup, safariSetup } from "./protocol.ts"
import { digest, sourceRevision } from "./revision.ts"
import { safariNativeSetup } from "./safari/fixture.ts"
import { runTests, type TestReceipt } from "./tests.ts"

const nextStep = {
  typecheck:
    "Install the project's TypeScript and run tsc --noEmit --noCheck false -p tsconfig.json.",
  build: "Run lapel zip with a fresh --outdir to inspect the production build.",
  archive: "Check that the ZIP contains the complete build and a root manifest.",
  catalog: "Check the registrations in lapel.tests.ts.",
  firefox:
    "Check the production manifest and Firefox 153+ on PATH or set LAPEL_FIREFOX_EXECUTABLE_PATH.",
  safari: safariSetup,
  chrome: "Install the Playwright Chromium binary and check the production manifest.",
  scenarios: "Run the affected id and layer with lapel test.",
}
type Check = keyof typeof nextStep
type Outcome = Status | "not-run" | "skipped-no-config"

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

interface VerifyOptions {
  readonly target: TargetName
  readonly base: string | undefined
  readonly plan: boolean
}

interface VerifiedReceipt extends TestReceipt {
  readonly status: Status
  readonly grade: ReturnType<typeof receiptGrade>
  readonly proof: {
    readonly target: BrowserSession["target"]
    readonly browserVersion: string
    readonly revision: string
    readonly catalogSha256: string
    readonly artifactSha256: string
    readonly base: VerificationPlan["base"]
  }
}

const chromeSetup =
  "Run lapel verify --clean --json on isolated Linux with Xvfb, xauth, xdotool, xclip and Playwright Chromium installed."

export async function verify(entry: string, { base, target, plan: planOnly }: VerifyOptions) {
  const nativeSetup = {
    chrome: chromeSetup,
    firefox: firefoxNativeSetup,
    safari: safariNativeSetup,
  }[target]
  const root = dirname(entry)
  const revision = sourceRevision(entry)
  const checks: Partial<Record<Check, Outcome>> = {
    typecheck: "not-run",
    build: "not-run",
    archive: "not-run",
    catalog: "not-run",
    [target]: "not-run",
    scenarios: "not-run",
  }
  const diagnostics: Diagnostic["fields"][] = []
  const receipts: VerifiedReceipt[] = []
  let artifact: Awaited<ReturnType<typeof extract>> | null = null
  let browser: Pick<BrowserSession, "target" | "version" | "native"> | null = null
  let plan: VerificationPlan | null = null
  let catalogSha256: string | null = null
  let required: ReturnType<typeof requirements> = []
  let evidence: ReturnType<typeof assess>["evidence"] = []
  let phase: Check = "typecheck"
  let status: Status | "planned" = "failed"
  let stale = false
  using scratch = mkdtempDisposableSync(join(tmpdir(), "lapel-verify-"))
  const outdir = join(scratch.path, "bundle")
  const unpacked = join(scratch.path, "unpacked")
  try {
    let requireEntries: ReturnType<typeof compilerProgram> | undefined
    if (!planOnly) {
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
      await run(root, [
        join(import.meta.dir, "lapel.ts"),
        "zip",
        entry,
        "--target",
        target,
        "--outdir",
        outdir,
      ])
      checks.build = "passed"
      phase = "archive"
      artifact = await extract(scratch.path, outdir, unpacked)
      checks.archive = "passed"
    }
    phase = "catalog"
    const catalog = await loadInspection(entry, target)
    catalogSha256 = digest(JSON.stringify(catalog.tests))
    stale = catalog.revision !== revision
    if (stale) throw new Error("Catalog revision mismatch")
    if (
      artifact &&
      !isDeepStrictEqual(
        catalog.manifest,
        JSON.parse(readFileSync(join(unpacked, "manifest.json"), "utf8")),
      )
    )
      throw new Diagnostic({
        code: "VerifyManifest",
        phase,
        message: "The inspected manifest differs from the packaged extension.",
        next: `Use deterministic declarations and check lapel inspect --target ${target} --json.`,
      })
    plan =
      base === undefined
        ? cleanPlan(entry, target, catalog)
        : changePlan(entry, base, target, catalog)
    required = requirements(catalog, plan)
    checks.catalog = "passed"
    if (requireEntries) {
      phase = "typecheck"
      const entries = catalog.scripts.map(({ entry }) => entry)
      if (catalog.popup) entries.push(catalog.popup.entry)
      requireEntries(entries.filter((source) => /\.[cm]?tsx?$/i.test(source)))
      checks.typecheck = "passed"
    }

    if (planOnly) {
      status = "planned"
    } else {
      if (!artifact) throw new Error("Missing archive")
      const selected = plan.affected.tests
      phase = target
      await using session = await openBrowser(
        target,
        unpacked,
        selected.some(needsNative),
        catalog.menus,
      )
      if (session.target !== target || !session.version)
        throw new Error("Browser identity mismatch")
      browser = { target, version: session.version, native: session.native }
      checks[target] = "passed"
      const proof = {
        target,
        browserVersion: session.version,
        revision,
        catalogSha256,
        artifactSha256: artifact.sha256,
        base: plan.base,
      }

      phase = "scenarios"
      const groups = Map.groupBy(selected, ({ id, layer }) => JSON.stringify([id, layer]))
      for (const group of groups.values()) {
        const first = group[0]
        if (!first) throw new Error("Empty test group")
        if (sourceRevision(entry) !== revision) {
          stale = true
          break
        }
        const { id, layer } = first
        // A missing display blocks this fixture alone. Preserve earlier failures
        // and let later groups contribute their own receipts and evidence.
        const blocked = target !== "chrome" && layer === "toolbar" && !session.native
        const receipt: TestReceipt = blocked
          ? {
              id,
              layer: "toolbar",
              revision,
              attempted: 0,
              passed: 0,
              failed: 0,
              failedCases: [],
              stale: false,
            }
          : await runTests({
              entry,
              revision,
              id,
              layer,
              target,
              session,
              tests: catalog.tests,
            })
        const status = blocked ? "blocked" : receiptStatus(receipt, group, revision)
        receipts.push({
          ...receipt,
          proof,
          grade: blocked ? "not-run" : receiptGrade(receipt),
          status,
        })
        if (status === "stale") {
          stale = true
          break
        }
        if (status === "blocked") {
          diagnostics.push({
            code: "VerifyBlocked",
            phase,
            resource: id,
            message: "Native input is unavailable in this browser session.",
            next: nativeSetup,
          })
        } else if (status !== "passed") {
          diagnostics.push({
            code: "VerifyScenarioFailed",
            phase,
            resource: id,
            message: `The ${layer} scenario group did not pass.`,
            next: nextStep.scenarios,
          })
        }
      }
      // A source edit can stop the loop before registered triggers are reached.
      // The incomplete run is stale and cannot establish missing registrations.
      if (stale) checks.scenarios = "stale"
      else {
        const assessment = assess(required, receipts, plan.coverage)
        status = assessment.status
        checks.scenarios = status
        evidence = assessment.evidence
        diagnostics.push(...assessment.diagnostics)
        phase = "catalog"
        try {
          stale = !isDeepStrictEqual(catalog, await loadInspection(entry, target))
        } catch {
          stale = true
        }
        if (!stale) saveBaseline(entry, target, catalog)
      }
      // Leaving this block disposes the browser. A teardown failure belongs
      // to the driver, even after a successful catalog refresh.
      phase = target
    }
  } catch (error) {
    const code = error instanceof Diagnostic ? error.fields.code : undefined
    stale ||= code === "VerifyStale" || code === "LAPEL_SOURCE_CHANGED"
    status =
      code === "LAPEL_FIREFOX_DISPLAY" ||
      code === "LAPEL_DRIVER_UNAVAILABLE" ||
      code === "VerifyBase" ||
      code === "VerifyBasePath"
        ? "blocked"
        : "failed"
    checks[phase] = stale ? "stale" : status
    if (!stale)
      diagnostics.push(
        error instanceof Diagnostic
          ? error.fields
          : {
              code: "VerifyFailed",
              phase,
              message: `Verification failed during ${phase}.`,
              next: nextStep[phase],
            },
      )
  }
  try {
    stale ||=
      sourceRevision(entry) !== revision ||
      (!!plan?.base && resolveBase(entry, plan.base.ref) !== plan.base.commit)
  } catch {
    stale = true
  }
  if (stale) {
    status = "stale"
    if (checks.scenarios !== "not-run") checks.scenarios = "stale"
    diagnostics.push({
      code: "VerifyStale",
      phase: "verify",
      message:
        "Sources, registrations or the Git base changed or became unreadable during verification.",
      next: `Run lapel verify --target ${target} --clean --json on a stable revision.`,
    })
  }
  return {
    ok: status === "passed" || status === "planned",
    status,
    clean: base === undefined,
    target,
    revision,
    stale,
    planOnly,
    plan,
    required,
    catalogSha256,
    checks,
    artifact,
    browser,
    receipts: stale
      ? receipts.map((receipt) => ({ ...receipt, stale: true, status: "stale" }))
      : receipts,
    evidence: stale ? evidence.map((item) => ({ ...item, status: "stale" })) : evidence,
    diagnostics,
  }
}
