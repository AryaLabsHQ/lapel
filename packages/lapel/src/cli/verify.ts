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
import { type TargetName, targetLabels } from "../target.ts"
import {
  type BrowserSession,
  needsNative,
  openBrowser,
  toolbarUnavailable,
} from "./browser-driver.ts"
import {
  changePlan,
  cleanPlan,
  type Inspection,
  loadInspection,
  resolveBase,
  saveBaseline,
  smartPlan,
  type VerificationPlan,
} from "./change-select.ts"
import { strictCoverage } from "./command-proof.ts"
import { focusPlan } from "./focused.ts"
import {
  chromeOnlyTests,
  localRequirements,
  openLocalBrowser,
  ranCases,
  skip,
  skipReason,
} from "./local.ts"
import { runOffline } from "./offline.ts"
import { assess, receiptGrade, receiptStatus, requirements, type Status } from "./proof.ts"
import {
  Diagnostic,
  firefoxNativeSetup,
  installationIssue,
  safariSetup,
  type TestRef,
} from "./protocol.ts"
import { digest, sourceRevision } from "./revision.ts"
import { runAdapter } from "./runner-adapter.ts"
import { groupTests } from "./runner-protocol.ts"
import { safariNativeSetup } from "./safari/fixture.ts"
import { runTests, type TestReceipt } from "./tests.ts"
import { type RunnerInputs, runnerInputs } from "./verify-inputs.ts"
import {
  diagnosticReport,
  evidenceSummary,
  explainGaps,
  receiptReport,
  rerun,
  selectionInfo,
  unverified,
  type VerificationRequest,
} from "./verify-report.ts"

const nextStep = {
  inputs:
    "Check target declarations, the Lapel installation and lockfile before repeating the command with --runner.",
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
type Outcome = Status | "partial" | "not-run" | "skipped-no-config"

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

export function buildZip(entry: string, target: BrowserSession["target"], outdir: string) {
  return run(dirname(entry), [
    join(import.meta.dir, "lapel.ts"),
    "zip",
    entry,
    "--target",
    target,
    "--outdir",
    outdir,
  ])
}

export async function extract(scratch: string, outdir: string, unpacked: string) {
  const archives = readdirSync(scratch).filter((name) => name.endsWith(".zip"))
  const [name] = archives
  if (!name || archives.length !== 1) throw new Error("Expected exactly one ZIP")
  const bytes = readFileSync(join(scratch, name))
  const sha256 = digest(bytes)
  const files = await new Bun.Archive(bytes).files()
  const built = readOutput(outdir)
  const manifest = built.get("manifest.json")
  if (
    !manifest ||
    name !==
      `bundle-${JSON.parse(new TextDecoder().decode(manifest)).version}-${sha256.slice(0, 12)}.zip` ||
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

interface VerifyOptions extends VerificationRequest {
  readonly target: TargetName
  readonly signal?: AbortSignal
  readonly inputs?: RunnerInputs
}

export async function runGroup(
  entry: string,
  session: BrowserSession,
  catalog: Inspection,
  { id, layer }: TestRef,
  nextDeadline?: () => number,
): Promise<TestReceipt> {
  const { revision, tests, target } = catalog
  if (toolbarUnavailable(session, layer))
    return {
      id,
      layer: "toolbar",
      revision,
      attempted: 0,
      passed: 0,
      failed: 0,
      failedCases: [],
      stale: false,
    }
  return runTests({
    entry,
    revision,
    id,
    layer,
    target,
    session,
    tests,
    nodes: catalog.nodes,
    group: true,
    ...(nextDeadline && { nextDeadline }),
  })
}

interface VerifiedReceipt extends TestReceipt {
  readonly status: Status
  readonly grade: ReturnType<typeof receiptGrade>
  readonly proof: {
    readonly target: BrowserSession["target"]
    /** Null for a lower layer on a machine without the target's browser. */
    readonly browserVersion: string | null
    readonly revision: string
    readonly catalogSha256: string
    readonly artifactSha256: string
    readonly base: VerificationPlan["base"]
  }
}

const chromeSetup =
  "Run lapel verify --clean --json on isolated Linux with Xvfb, xauth, xdotool, xclip and Playwright Chromium installed."

export async function verify(entry: string, options: VerifyOptions) {
  const { base, target, plan: planOnly, runner, focus, signal, inputs: shared, smart } = options
  const { local, strict } = options
  const offline = typeof runner === "object"
  const nativeSetup = offline
    ? `Check the local Docker engine and the packaged ${targetLabels[target]} fixtures, then rerun with --offline.`
    : runner
      ? target === "safari"
        ? "Check the interaction by hand on the isolated Mac. Repeating with --runner cannot automate Safari extension actions."
        : "Check the prepared Linux runner's isolated display and input tools before repeating the command with --runner."
      : {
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
  let frameMenus: string[] = []
  const receipts: VerifiedReceipt[] = []
  let artifact: Awaited<ReturnType<typeof extract>> | null = null
  let browser: Pick<BrowserSession, "target" | "version" | "native"> | null = null
  let plan: VerificationPlan | null = null
  let reason: ReturnType<typeof smartPlan>["reason"] | undefined
  let catalogSha256: string | null = null
  let nodes: Inspection["nodes"] = []
  let selection: ReturnType<typeof focusPlan> | undefined
  let required: ReturnType<typeof requirements> = []
  let evidence: ReturnType<typeof assess>["evidence"] = []
  const skipped = new Map<TestRef, string>()
  let left: readonly ReturnType<typeof requirements>[number][] = []
  let ranPlan: VerificationPlan | null = null
  let chromeOnly: readonly TestRef[] = []
  let phase: Check = "typecheck"
  let status: Status | "partial" | "planned" | "unaffected" = "failed"
  let stale = false
  let execution: Awaited<ReturnType<typeof runAdapter>> | undefined
  let inputs = shared
  using scratch = mkdtempDisposableSync(join(tmpdir(), "lapel-verify-"))
  const outdir = join(scratch.path, "bundle")
  const unpacked = join(scratch.path, "unpacked")
  try {
    if (offline && target === "safari") {
      phase = "safari"
      throw new Diagnostic({
        code: "VerifyOfflineUnavailable",
        status: "blocked",
        target,
        phase,
        message: "Safari is not available offline.",
        next: "Run bun lapel verify --target safari --clean --json on a prepared Mac, or add --local to run what this machine can.",
      })
    }
    let requireEntries: ReturnType<typeof compilerProgram> | undefined
    if (!planOnly) {
      if (runner) {
        phase = "inputs"
        inputs ??= await runnerInputs(entry)
        checks.inputs = "passed"
        phase = "typecheck"
      }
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
      await buildZip(entry, target, outdir)
      checks.build = "passed"
      phase = "archive"
      artifact = await extract(scratch.path, outdir, unpacked)
      checks.archive = "passed"
    }
    phase = "catalog"
    const catalog = await loadInspection(entry, target)
    catalogSha256 = digest(JSON.stringify(catalog.tests))
    nodes = catalog.nodes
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
    if (smart) {
      const result = smartPlan(
        entry,
        base ?? "HEAD",
        target,
        catalog,
        offline && !!(runner.baselines || runner.previousZip),
      )
      plan = result.plan
      reason = result.reason
    } else {
      plan =
        base === undefined
          ? cleanPlan(entry, target, catalog)
          : changePlan(entry, base, target, catalog)
    }
    if (focus) {
      if (!offline || !inputs || planOnly || target !== "chrome" || base !== undefined)
        throw new Error("Invalid browser selection")
      selection = focusPlan(entry, inputs, catalog, plan, focus, runner)
      plan = selection.plan
    }
    if (strict) plan = { ...plan, coverage: strictCoverage(catalog.nodes, plan, target) }
    required = requirements(catalog, plan)
    // Installed scenarios never apply to another browser. Containers and --local say so.
    if ((offline || local) && target !== "chrome") chromeOnly = await chromeOnlyTests(entry)
    if (
      target === "safari" &&
      catalog.permissions.activeTab &&
      !catalog.manifest.host_permissions
    ) {
      const affected = new Set(plan.affected.ids)
      frameMenus = catalog.menus
        .filter(
          ({ name, contexts }) =>
            affected.has(name) && (contexts.includes("frame") || contexts.includes("selection")),
        )
        .map(({ name }) => name)
    }
    checks.catalog = "passed"
    if (requireEntries) {
      phase = "typecheck"
      const entries = catalog.scripts.map(({ entry }) => entry)
      if (catalog.popup) entries.push(catalog.popup.entry)
      if (catalog.newTab) entries.push(catalog.newTab.entry)
      if (catalog.worker) entries.push(catalog.worker.entry)
      for (const { entry } of catalog.compute ?? []) entries.push(entry)
      requireEntries(entries.filter((source) => /\.[cm]?tsx?$/i.test(source)))
      checks.typecheck = "passed"
    }

    if (selection && !plan.affected.tests.length) {
      // Skipping unaffected tests establishes no fresh proof for this revision.
      status = "unaffected"
    } else if (planOnly) {
      status = "planned"
    } else {
      if (!artifact) throw new Error("Missing archive")
      const selected = plan.affected.tests
      phase = target
      if (runner) {
        if (
          !inputs ||
          inputs.revision !== revision ||
          !inputs.targets.includes(target) ||
          !isDeepStrictEqual(inputs, await runnerInputs(entry))
        ) {
          stale = true
          throw new Error("Runner inputs changed")
        }
        execution = offline
          ? await runOffline(
              entry,
              runner,
              inputs,
              catalog,
              plan,
              artifact.sha256,
              signal,
              selection?.dependencyDigest,
              () =>
                diagnostics.push({
                  code: "VerifyImageLeftover",
                  target,
                  phase: target,
                  message: "Docker did not remove this run's project image.",
                  next: "Run bun lapel browsers prune to see it, then add --yes to remove it.",
                }),
            )
          : await runAdapter(runner, inputs, catalog, plan, artifact.sha256, signal)
        browser = execution.browser
      }
      await using session = runner
        ? undefined
        : local
          ? await openLocalBrowser(target, unpacked, catalog.menus, selected)
          : await openBrowser(target, unpacked, selected.some(needsNative), catalog.menus, selected)
      if (session)
        browser = { target: session.target, version: session.version, native: session.native }
      // Only --local can go on without a browser, and then runs the lower layers alone.
      if (browser || !local) {
        if (browser?.target !== target || !browser.version)
          throw new Error("Browser identity mismatch")
        checks[target] = "passed"
      }
      if (local)
        for (const test of selected) {
          const reason = skipReason(test, target, session)
          if (reason) skipped.set(test, reason)
        }
      const proof = {
        target,
        browserVersion: browser?.version ?? null,
        revision,
        catalogSha256,
        artifactSha256: artifact.sha256,
        base: plan.base,
      }

      phase = "scenarios"
      for (const group of groupTests(selected).values()) {
        if (!group[0]) throw new Error("Empty test group")
        const ran = group.filter((test) => !skipped.has(test))
        const [first] = ran
        if (!first) continue
        if (sourceRevision(entry) !== revision) {
          stale = true
          break
        }
        const { id, layer } = first
        const blocked = !!browser && toolbarUnavailable(browser, layer)
        const result = session
          ? await runGroup(entry, session, catalog, first)
          : local
            ? await runTests({
                entry,
                revision,
                id,
                layer,
                target,
                tests: catalog.tests,
                nodes: catalog.nodes,
                group: true,
              })
            : execution?.receipts[receipts.length]
        if (!result) throw new Error("Missing runner result")
        const receipt = local ? ranCases(result, group, new Set(ran)) : result
        const status = blocked ? "blocked" : receiptStatus(receipt, ran, revision)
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
        for (const scenario of receipt.scenarios ?? []) {
          if (!scenario.code) continue
          const issue = installationIssue(scenario.code)
          diagnostics.push({ ...issue, resource: id, field: scenario.name })
        }
        const other = receipt.scenarios?.filter((item) => item.status === status)
        if (other?.length && other.every((item) => item.code)) continue
        if (status === "blocked") {
          let operation = other?.find((item) => !item.code)?.failedStep
          let message =
            operation && operation !== "display"
              ? `The isolated browser cannot perform ${operation}.`
              : "Native input is unavailable in this browser session."
          if (target === "safari") {
            operation =
              layer === "toolbar" ? "popup.open" : required.find((item) => item.id === id)?.required
            message = `SafariDriver installed the extension but cannot perform ${operation ?? "extension actions"}.`
          }
          diagnostics.push({
            code: "VerifyBlocked",
            phase,
            resource: id,
            ...(operation && { field: operation }),
            message,
            next: nativeSetup,
          })
        } else if (status !== "passed") {
          diagnostics.push({
            code: "VerifyScenarioFailed",
            phase,
            field: layer,
            resource: id,
            message: `The ${layer} scenario group did not pass.`,
            next: offline
              ? target === "chrome"
                ? "Check receipts[].failures for the owner rerun. Reuse your original --id and fixture inputs to repeat the same selection. Add --capture-failures --artifacts <fresh-folder> to save failure screenshots locally."
                : "Check receipts[].failures for the failing case, then repeat this command with --offline."
              : runner
                ? "Inspect the failed case on the prepared runner before repeating the command with --runner."
                : nextStep.scenarios,
          })
        }
      }
      // A source edit can stop the loop before registered triggers are reached.
      // The incomplete run is stale and cannot establish missing registrations.
      if (stale) checks.scenarios = "stale"
      else {
        ranPlan = plan
        if (skipped.size) {
          const tests = plan.affected.tests.filter((test) => !skipped.has(test))
          ranPlan = { ...plan, affected: { ...plan.affected, tests } }
          ;({ held: required, left } = localRequirements(
            catalog,
            plan,
            required,
            skipped,
            receipts,
          ))
        }
        if (skipped.size && !receipts.length) {
          status = "blocked"
          diagnostics.push({
            code: "VerifyLocalEmpty",
            target,
            phase,
            message: "None of the selected tests can run on this machine.",
            next: "Use the rerun commands in skipped[], usually with --offline.",
          })
        } else {
          const assessment = assess(required, receipts, plan.coverage, {
            nodes: catalog.nodes,
            tests: ranPlan.affected.tests,
            ...(strict && { strict }),
          })
          // Skipped cases leave a passing run partial. They never count as passed.
          status = skipped.size && assessment.status === "passed" ? "partial" : assessment.status
          // To --strict, a trigger that only a skipped case could show is a gap like any other.
          if (strict && left.length && status === "partial") status = "incomplete"
          evidence = assessment.evidence
          diagnostics.push(...assessment.diagnostics)
        }
        checks.scenarios = status
        phase = "catalog"
        try {
          stale =
            !isDeepStrictEqual(catalog, await loadInspection(entry, target)) ||
            (!!inputs && !shared && !isDeepStrictEqual(inputs, await runnerInputs(entry)))
        } catch {
          stale = true
        }
        if (!stale && !focus) saveBaseline(entry, target, catalog)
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
      code === "LAPEL_INSTALLATION_OFFLINE" ||
      code === "VerifyOfflineUnavailable" ||
      code === "VerifyRunnerUnavailable" ||
      code === "VerifyRunnerBlocked" ||
      code === "VerifyRunnerMismatch" ||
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
  signal?.throwIfAborted()
  try {
    stale ||=
      sourceRevision(entry) !== revision ||
      (!!inputs &&
        !shared &&
        !execution &&
        !isDeepStrictEqual(inputs, await runnerInputs(entry))) ||
      (!!plan?.base && resolveBase(entry, plan.base.ref) !== plan.base.commit) ||
      selection?.stale() === true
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
        "Sources, registrations, runner inputs or the Git base changed or became unreadable during verification.",
      next:
        runner || local
          ? "Repeat the same command on a stable revision."
          : `Run lapel verify --target ${target} --clean --json on a stable revision.`,
    })
  }
  if (!stale && status === "passed") selection?.accept()
  if (!stale && frameMenus.length)
    diagnostics.push({
      code: "VerifySafariFrameMenu",
      target,
      phase: "plan",
      field: "activeTab",
      related: frameMenus,
      message:
        "With activeTab alone, a context menu visible on the main page may be missing inside a subframe, including a srcdoc frame.",
      next: "Check the menu in the intended frame and verify its effect there. A main-page result cannot establish frame access.",
    })
  const command = rerun(entry, target, options, plan?.base?.commit)
  const affected = smart ? reason === "affected" : base !== undefined
  return {
    ok:
      status === "passed" ||
      status === "partial" ||
      status === "planned" ||
      status === "unaffected",
    status,
    clean: base === undefined && !focus && !smart,
    selection: {
      ...selectionInfo(options, plan?.base?.commit),
      scope: !plan ? "pending" : focus ? "focused" : affected ? "affected" : "all",
      ...(reason && { reason }),
    },
    rerun: command,
    ...(focus && { focus, baseline: selection?.baseline ?? null }),
    target,
    ...(strict && { strict }),
    revision,
    stale,
    planOnly,
    plan,
    required,
    catalogSha256,
    checks,
    artifact,
    browser,
    ...(execution && {
      runner: {
        platform: execution.platform,
        toolchain: execution.job.toolchain,
        jobId: execution.job.id,
      },
    }),
    receipts: receipts.map((receipt) => receiptReport(target, receipt, stale)),
    evidenceSummary: evidenceSummary(
      ranPlan ?? plan,
      receipts,
      !stale && checks[target] === "passed" && checks.archive === "passed",
    ),
    unverified: explainGaps(
      [
        ...left.map((item) => ({ id: item.id, required: item.required, reason: "skipped" })),
        // A requirement left by a skip already names its ID.
        ...unverified(plan, required, evidence, diagnostics, stale).filter(
          (gap) => gap.required !== undefined || !left.some((item) => item.id === gap.id),
        ),
      ],
      {
        entry,
        target,
        options,
        plan,
        ...(!stale && { nodes, ran: ranPlan?.affected.tests ?? [], receipts }),
      },
    ),
    ...(local &&
      !planOnly && {
        skipped: [...skipped].map(([test, reason]) =>
          skip(entry, target, test, reason, options, plan?.base?.commit),
        ),
      }),
    ...(chromeOnly.length && {
      chromeOnly: chromeOnly.map((test) =>
        skip(
          entry,
          "chrome",
          test,
          "Installed scenarios run in Chrome only.",
          options,
          plan?.base?.commit,
        ),
      ),
    }),
    evidence: stale ? evidence.map((item) => ({ ...item, status: "stale" })) : evidence,
    diagnostics: diagnosticReport(target, diagnostics, command),
  }
}
