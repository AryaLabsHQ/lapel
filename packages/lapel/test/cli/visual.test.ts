import { expect, test } from "bun:test"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { crc32, deflateSync } from "node:zlib"
import { Schema } from "effect"
import { BrowserFailure, CaseFailure } from "../../src/cli/failure.ts"
import { digest } from "../../src/cli/revision.ts"
import type { TestReceipt } from "../../src/cli/tests.ts"
import {
  captureVisual,
  collectVisuals,
  exportVisuals,
  stageBaselines,
  visualBudget,
} from "../../src/cli/visual.ts"
import { VisualReceipt } from "../../src/cli/visual-protocol.ts"

function chunk(name: string, bytes: Buffer) {
  const result = Buffer.alloc(12 + bytes.length)
  result.writeUInt32BE(bytes.length)
  result.write(name, 4)
  bytes.copy(result, 8)
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4)
  return result
}

function png(rows: number[] | Buffer, width = 2, height = 1, color = 2, level = -1) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = color
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from(rows), { level })),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

const image = png([0, 10, 20, 30, 40, 50, 60])
const capture = { kind: "screenshot", name: "toolbar" } as const
const compare = { kind: "expectScreenshot", name: "toolbar" } as const
const rejected = "Could not verify the screenshot"

function workspace() {
  const temp = mkdtempDisposableSync(join(tmpdir(), "lapel-visual-"))
  const saved = {
    LAPEL_ARTIFACTS: process.env.LAPEL_ARTIFACTS,
    LAPEL_BASELINES: process.env.LAPEL_BASELINES,
  }
  delete process.env.LAPEL_ARTIFACTS
  delete process.env.LAPEL_BASELINES
  const actual = join(temp.path, "actual")
  const expected = join(temp.path, "expected")
  const output = join(temp.path, "out")
  mkdirSync(expected)
  return {
    actual,
    expected,
    output,
    root: temp.path,
    enable() {
      process.env.LAPEL_ARTIFACTS = actual
      process.env.LAPEL_BASELINES = expected
    },
    [Symbol.dispose]() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      temp[Symbol.dispose]()
    },
  }
}

test("capture only measures by default and requires explicit comparison inputs", async () => {
  using run = workspace()
  const visual = await captureVisual({ ...capture, locator: { selector: "PRIVATE" } }, image)
  expect(visual).toEqual({
    id: "toolbar",
    width: 2,
    height: 1,
    bytes: image.length,
    sha256: digest(image),
    persisted: false,
  })
  await expect(captureVisual(compare, image)).rejects.toThrow(rejected)
  run.enable()
  await expect(captureVisual(compare, image)).rejects.toThrow(rejected)
  expect(existsSync(run.actual)).toBe(false)
  const receipt = browserResult("passed", visual)
  expect(collectVisuals([receipt])).toEqual([visual])
  expect(() => collectVisuals([receipt, receipt])).toThrow("Invalid screenshot receipts")
  const extra = { ...visual, selector: "PRIVATE" }
  expect(() => collectVisuals([browserResult("passed", extra)])).toThrow(
    "Invalid screenshot receipts",
  )
})

test("a repeated digest-only name fails just that step across registration owners", async () => {
  using run = workspace()
  const budget = visualBudget()
  const first = await captureVisual(capture, image, budget)
  const error = await captureVisual(capture, image, budget).catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(BrowserFailure)
  expect(error).toMatchObject({ detail: { category: "duplicate-screenshot" } })
  expect(JSON.stringify(error)).not.toContain(capture.name)
  const next = await captureVisual({ ...capture, name: "next" }, image, budget)
  expect(
    collectVisuals([
      browserResult("passed", first),
      { ...browserResult("failed"), id: "Other" },
      { ...browserResult("passed", next), id: "Other" },
    ]),
  ).toEqual([first, next])
  expect(await captureVisual(capture, image, visualBudget())).toEqual(first)
  expect(existsSync(run.actual)).toBe(false)
})

test("digest-only sessions keep their first 64 receipts when the next capture fails", async () => {
  using run = workspace()
  const budget = visualBudget()
  const results: TestReceipt[] = []
  for (let i = 0; i < 64; i++) {
    const visual = await captureVisual({ ...capture, name: `shot-${i}` }, image, budget)
    results.push({ ...browserResult("passed", visual), id: `Panel${i}` })
  }
  await expect(captureVisual(capture, image, budget)).rejects.toMatchObject({
    detail: { category: "screenshot-limit" },
  })
  expect(collectVisuals([...results, browserResult("failed")])).toHaveLength(64)
  expect(existsSync(run.actual)).toBe(false)
})

test("failed captures do not spend the budget and recorded failure images count toward the limit", async () => {
  using run = workspace()
  run.enable()
  const budget = visualBudget()
  await expect(captureVisual(compare, image, budget)).rejects.toThrow(rejected)
  await captureVisual(capture, image, budget)
  for (let i = 1; i < 63; i++)
    await captureVisual({ ...capture, name: `capture-${i}` }, image, budget)
  const failure = { ...capture, name: `failure-${"b".repeat(32)}` }
  await captureVisual(failure, image, budget)
  await expect(
    captureVisual({ ...capture, name: "overflow" }, image, budget),
  ).rejects.toMatchObject({
    detail: { category: "screenshot-limit" },
  })
  expect(readdirSync(run.actual)).toHaveLength(64)
  expect(existsSync(join(run.actual, "overflow.png"))).toBe(false)
})

test("encoded bytes accumulate across digest-only captures and leave room after rejecting an overrun", async () => {
  using run = workspace()
  const budget = visualBudget()
  await expect(
    captureVisual(capture, Buffer.alloc(8 * 1024 * 1024 + 1), budget),
  ).rejects.toMatchObject({
    detail: { category: "screenshot-limit" },
  })
  // Uncompressed RGB scanlines fill the byte budget within the pixel and count limits.
  const large = png(Buffer.alloc((2048 * 3 + 1) * 1280), 2048, 1280, 2, 0)
  for (let i = 0; i < 8; i++) await captureVisual({ ...capture, name: `large-${i}` }, large, budget)
  await expect(captureVisual(capture, large, budget)).rejects.toMatchObject({
    detail: { category: "screenshot-limit" },
  })
  expect((await captureVisual(capture, image, budget)).persisted).toBe(false)
  expect(existsSync(run.actual)).toBe(false)
})

test("round trips private PNGs without overwriting, and rejects mismatched guest files", async () => {
  using run = workspace()
  run.enable()
  const visual = await captureVisual(capture, image)
  expect(visual.persisted).toBe(true)
  await expect(captureVisual(capture, image)).rejects.toThrow(rejected)
  for (const receipt of [
    { ...visual, bytes: image.length - 1 },
    { ...visual, sha256: "0".repeat(64) },
    { ...visual, width: 1 },
    { ...visual, persisted: false },
    { ...visual, path: "PRIVATE" },
    { ...visual, id: "../toolbar" },
  ])
    await expect(exportVisuals(run.actual, run.output, [receipt])).rejects.toThrow("Cannot verify")
  await expect(exportVisuals(run.actual, run.output, [])).rejects.toThrow("Cannot verify")
  expect(existsSync(run.output)).toBe(false)
  await exportVisuals(run.actual, run.output, [visual])
  const out = join(run.output, "toolbar.png")
  expect(statSync(out).mode & 0o777).toBe(0o600)
  expect(readFileSync(out)).toEqual(image)
  await expect(exportVisuals(run.actual, run.output, [visual])).rejects.toThrow("Cannot verify")
  expect(readFileSync(out)).toEqual(image)
})

function browserResult(
  status: "passed" | "failed" | "blocked",
  visual?: VisualReceipt,
): TestReceipt {
  const passed = status === "passed"
  return {
    id: "Panel",
    layer: "browser",
    revision: "x",
    attempted: 1,
    failed: passed ? 0 : 1,
    passed: passed ? 1 : 0,
    failedCases: passed ? [] : [1],
    stale: false,
    scenarios: [
      {
        name: "Panel",
        status,
        ...(!passed && { failedStep: "popup.control" }),
        steps: visual
          ? [
              {
                op: "popup.control",
                control: "screenshot",
                mode: "browser",
                mechanism: "cdp",
                visual,
              },
            ]
          : [],
      },
    ],
  }
}

test("unreported captures never leave a failed or blocked run and invalidate a passing run", async () => {
  using run = workspace()
  run.enable()
  await captureVisual({ ...capture, name: "interrupted" }, image)
  const visual = await captureVisual(capture, image)
  const passing = [browserResult("passed", visual)]
  await expect(exportVisuals(run.actual, run.output, [visual], undefined, passing)).rejects.toThrow(
    "Cannot verify",
  )
  expect(existsSync(run.output)).toBe(false)
  for (const status of ["failed", "blocked"] as const) {
    const results = [browserResult(status, visual)]
    const target = join(run.output, status)
    await exportVisuals(run.actual, target, collectVisuals(results), undefined, results)
    expect(readdirSync(target)).toEqual(["toolbar.png"])
    expect(readFileSync(join(target, "toolbar.png"))).toEqual(image)
  }
  const failed = [browserResult("failed")]
  const empty = join(run.output, "empty")
  await expect(exportVisuals(run.actual, empty, [visual], undefined, failed)).rejects.toThrow(
    "Cannot verify",
  )
  await exportVisuals(run.actual, empty, [], undefined, failed)
  expect(readdirSync(empty)).toEqual([])
})

test("failure evidence is verified and shares the screenshot ID space with completed steps", async () => {
  using run = workspace()
  run.enable()
  const reported = await captureVisual(capture, image)
  const failure = await captureVisual({ ...capture, name: `failure-${"a".repeat(32)}` }, image)
  await captureVisual({ ...capture, name: "interrupted" }, image)
  const result = browserResult("failed", reported)
  const diagnostic = Schema.decodeUnknownSync(CaseFailure, { onExcessProperty: "error" })({
    case: 1,
    file: "lapel.tests.ts",
    category: "browser",
    step: "popup.control",
    stepIndex: 2,
    control: "expectVisible",
    rerun: "bun lapel test --target chrome --id Panel --layer browser --offline --json",
    visual: failure,
  })
  const results = [{ ...result, failures: [diagnostic] }]
  const visuals = collectVisuals(results)
  expect(visuals).toEqual([reported, failure])
  expect(() =>
    collectVisuals([{ ...result, failures: [{ ...diagnostic, visual: reported }] }]),
  ).toThrow("Invalid screenshot receipts")
  await exportVisuals(run.actual, run.output, visuals, undefined, results)
  expect(readdirSync(run.output).sort()).toEqual([`${failure.id}.png`, "toolbar.png"])
  writeFileSync(join(run.actual, `${failure.id}.png`), png([0, 0, 0, 0, 0, 0, 0]))
  await expect(
    exportVisuals(run.actual, join(run.root, "other"), visuals, undefined, results),
  ).rejects.toThrow("Cannot verify")
})

test("an interrupted run still rejects missing files, invalid leftovers and unsafe names", async () => {
  using run = workspace()
  run.enable()
  const visual = await captureVisual(capture, image)
  const missing = { ...visual, id: "missing" }
  await expect(
    exportVisuals(run.actual, run.output, [missing], undefined, [browserResult("failed", missing)]),
  ).rejects.toThrow("Cannot verify")
  const results = [browserResult("failed", visual)]
  const extra = join(run.actual, "extra.png")
  writeFileSync(extra, "PRIVATE")
  await expect(exportVisuals(run.actual, run.output, [visual], undefined, results)).rejects.toThrow(
    "Cannot verify",
  )
  truncateSync(extra, 8 * 1024 * 1024 + 1)
  await expect(exportVisuals(run.actual, run.output, [visual], undefined, results)).rejects.toThrow(
    "Cannot verify",
  )
  writeFileSync(extra, image)
  writeFileSync(join(run.actual, "extra.txt"), image)
  await expect(exportVisuals(run.actual, run.output, [visual], undefined, results)).rejects.toThrow(
    "Cannot verify",
  )
  expect(existsSync(run.output)).toBe(false)
})

test("compares pixels across PNG filters and RGB or opaque RGBA encodings", async () => {
  using run = workspace()
  run.enable()
  const baseline = png(
    [
      0, 10, 20, 30, 40, 50, 60, 1, 10, 20, 30, 30, 30, 30, 2, 0, 0, 0, 0, 0, 0, 3, 5, 10, 15, 15,
      15, 15, 4, 0, 0, 0, 0, 0, 0,
    ],
    2,
    5,
  )
  const actual = png(Array(5).fill([0, 10, 20, 30, 255, 40, 50, 60, 255]).flat(), 2, 5, 6)
  writeFileSync(join(run.expected, "toolbar.png"), baseline)
  const stage = join(run.root, "snapshot")
  await stageBaselines(run.expected, stage)
  const receipt = await captureVisual(compare, actual)
  expect(receipt).toMatchObject({
    matched: true,
    diffPixels: 0,
    baselineSha256: digest(baseline),
    sha256: digest(actual),
  })
  await exportVisuals(run.actual, run.output, [receipt], stage)
  expect(readFileSync(join(run.output, "toolbar.png"))).toEqual(actual)
})

test("counts each changed pixel once, honors inclusive tolerances and always fails on size", async () => {
  using run = workspace()
  run.enable()
  for (const name of ["strict", "tolerant", "alpha", "size"])
    writeFileSync(join(run.expected, `${name}.png`), image)
  const changed = png([0, 20, 30, 40, 41, 50, 60])
  const strict = await captureVisual({ ...compare, name: "strict" }, changed)
  expect(strict).toMatchObject({ matched: false, diffPixels: 2, threshold: 0, maxDiffPixels: 0 })
  const tolerant = await captureVisual(
    { ...compare, name: "tolerant", maxDiffPixels: 1, threshold: 1 / 255 },
    changed,
  )
  expect(tolerant).toMatchObject({ matched: true, diffPixels: 1 })
  const alpha = await captureVisual(
    { ...compare, name: "alpha" },
    png([0, 10, 20, 30, 254, 40, 50, 60, 255], 2, 1, 6),
  )
  expect(alpha).toMatchObject({ matched: false, diffPixels: 1 })
  const size = await captureVisual(
    { ...compare, name: "size", maxDiffPixels: 2, threshold: 1 },
    png([0, 10, 20, 30], 1),
  )
  expect(size).toMatchObject({ matched: false, baselineWidth: 2, width: 1 })
  expect(size.diffPixels).toBeUndefined()
  const isReceipt = Schema.is(VisualReceipt)
  expect(isReceipt({ ...strict, matched: true })).toBe(false)
  expect(isReceipt({ ...tolerant, diffPixels: undefined })).toBe(false)
  expect(isReceipt({ ...size, matched: true })).toBe(false)
  const forged = { ...strict, matched: true, diffPixels: 0 }
  expect(isReceipt(forged)).toBe(true)
  await expect(
    exportVisuals(run.actual, run.output, [forged, tolerant, alpha, size], run.expected),
  ).rejects.toThrow("Cannot verify")
  expect(existsSync(run.output)).toBe(false)
  await exportVisuals(run.actual, run.output, [strict, tolerant, alpha, size], run.expected)
  expect(readFileSync(join(run.output, "strict.png"))).toEqual(changed)
})

test("rejects damaged, oversized, concatenated or metadata-bearing captures before output", async () => {
  using run = workspace()
  run.enable()
  const badCrc = Buffer.from(image)
  badCrc[29] = 0
  for (const bytes of [
    image.subarray(0, -1),
    badCrc,
    Buffer.concat([image, image]),
    png([5, 0, 0, 0, 0, 0, 0]),
    png([0, 0, 0, 0, 0, 0, 0, 1]),
    png([0], 8193),
    png([0], 8192, 8192),
    Buffer.concat([
      image.subarray(0, 33),
      chunk("tEXt", Buffer.from("PRIVATE")),
      image.subarray(33),
    ]),
  ])
    await expect(captureVisual(capture, bytes)).rejects.toThrow(rejected)
  expect(existsSync(run.actual)).toBe(false)
})

test("rejects path escapes, linked ancestors, linked inputs and linked destinations", async () => {
  using run = workspace()
  run.enable()
  for (const name of ["../escape", "A", "a.b", "a/b", "a".repeat(65), "a\n"]) {
    await expect(captureVisual({ ...capture, name }, image)).rejects.toThrow(rejected)
  }
  expect(existsSync(join(run.root, "escape.png"))).toBe(false)
  const path = join(run.root, "private")
  writeFileSync(path, image)
  symlinkSync(path, join(run.expected, "toolbar.png"))
  await expect(captureVisual(compare, image)).rejects.toThrow(rejected)
  await expect(stageBaselines(run.expected, run.output)).rejects.toThrow("Cannot stage")
  symlinkSync(run.expected, run.actual)
  process.env.LAPEL_ARTIFACTS = join(run.actual, "nested")
  await expect(captureVisual(capture, image)).rejects.toThrow(rejected)
  expect(readdirSync(run.expected)).toEqual(["toolbar.png"])
  const hard = join(run.root, "links")
  mkdirSync(hard)
  linkSync(path, join(hard, "toolbar.png"))
  await expect(stageBaselines(hard, run.output)).rejects.toThrow("Cannot stage")
  expect(readFileSync(path)).toEqual(image)
})

test("bounds the baseline inventory by count and size before staging", async () => {
  using run = workspace()
  for (let i = 0; i < 65; i++) writeFileSync(join(run.expected, `toolbar-${i}.png`), image)
  await expect(stageBaselines(run.expected, run.output)).rejects.toThrow("Cannot stage")
  mkdirSync(run.actual)
  const file = join(run.actual, "toolbar.png")
  writeFileSync(file, image)
  truncateSync(file, 8 * 1024 * 1024 + 1)
  await expect(stageBaselines(run.actual, run.output)).rejects.toThrow("Cannot stage")
  expect(existsSync(run.output)).toBe(false)
})
