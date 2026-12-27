import assert from "node:assert/strict"
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join, resolve, sep } from "node:path"
import { Schema } from "effect"
import { type Control, ScreenshotName } from "../testing/controls.ts"
import { BrowserFailure } from "./failure.ts"
import { digest } from "./revision.ts"
import type { TestReceipt } from "./tests.ts"
import { countDifferences, decodeScreenshot } from "./visual-png.ts"
import { maxPngBytes, VisualReceipt } from "./visual-protocol.ts"

const maxScreenshots = 64
const maxBytes = 64 * 1024 * 1024
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const validName = Schema.is(ScreenshotName)
const parseReceipt = Schema.decodeUnknownOption(VisualReceipt, { onExcessProperty: "error" })
type Capture = Extract<Control, { kind: "screenshot" | "expectScreenshot" }>

function directory(path: string, create = false) {
  assert(path)
  // Darwin exposes the system temporary directories under these aliases.
  const absolute = resolve(path)
  const root =
    process.platform === "darwin"
      ? absolute.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1")
      : absolute
  let current: string = sep
  for (const part of root.split(sep).filter(Boolean)) {
    current = join(current, part)
    const info = lstatSync(current, { throwIfNoEntry: false })
    if (create && !info) mkdirSync(current, { mode: 0o700 })
    else assert(info?.isDirectory())
  }
  const fd = openSync(root, readFlags | constants.O_DIRECTORY)
  try {
    // Keep runner file lookups anchored even if the directory is renamed.
    const base = process.platform === "linux" ? `/proc/self/fd/${fd}` : root
    assert(realpathSync(base) === root)
    return { base, [Symbol.dispose]: () => closeSync(fd) }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function inventory(base: string) {
  const names = new Set<string>()
  let bytes = 0
  const dir = opendirSync(base)
  try {
    for (let file = dir.readSync(); file; file = dir.readSync()) {
      assert(file.name.endsWith(".png") && validName(file.name.slice(0, -4)))
      const info = lstatSync(join(base, file.name))
      assert(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= maxPngBytes)
      bytes += info.size
      names.add(file.name)
      assert(bytes <= maxBytes && names.size <= maxScreenshots)
    }
  } finally {
    dir.closeSync()
  }
  return { names, bytes }
}

function read(base: string, name: string) {
  const fd = openSync(join(base, name), readFlags)
  try {
    const info = fstatSync(fd)
    assert(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= maxPngBytes)
    const buffer = Buffer.alloc(info.size + 1)
    assert(readSync(fd, buffer) === info.size)
    return buffer.subarray(0, info.size)
  } finally {
    closeSync(fd)
  }
}

function write(base: string, files: Map<string, Buffer>) {
  const created: string[] = []
  try {
    for (const [name, bytes] of files) {
      const path = join(base, name)
      const fd = openSync(path, "wx", 0o600)
      created.push(path)
      try {
        writeFileSync(fd, bytes)
      } finally {
        closeSync(fd)
      }
    }
  } catch (error) {
    for (const path of created) unlinkSync(path)
    throw error
  }
}

function measure(
  id: string,
  bytes: Buffer,
  persisted: boolean,
  comparison?: {
    readonly baseline: Buffer
    readonly threshold?: number
    readonly maxDiffPixels?: number
  },
): VisualReceipt {
  const actual = decodeScreenshot(bytes)
  const measurement = {
    id,
    persisted,
    bytes: bytes.length,
    width: actual.width,
    height: actual.height,
    sha256: digest(bytes),
  }
  if (!comparison) return measurement
  const { baseline, threshold = 0, maxDiffPixels = 0 } = comparison
  const expected = decodeScreenshot(baseline)
  const diffPixels = countDifferences(actual, expected, threshold)
  return {
    ...measurement,
    baselineSha256: digest(baseline),
    baselineWidth: expected.width,
    baselineHeight: expected.height,
    threshold,
    maxDiffPixels,
    ...(diffPixels !== undefined && { diffPixels }),
    matched: diffPixels !== undefined && diffPixels <= maxDiffPixels,
  }
}

export function visualBudget() {
  return { names: new Set<string>(), bytes: 0 }
}
export type VisualBudget = ReturnType<typeof visualBudget>

export async function captureVisual(
  control: Capture,
  png: Uint8Array,
  budget: VisualBudget = visualBudget(),
): Promise<VisualReceipt> {
  const { name: id } = control
  if (budget.names.has(id)) throw new BrowserFailure({ category: "duplicate-screenshot" })
  if (
    png.byteLength > maxPngBytes ||
    budget.names.size >= maxScreenshots ||
    budget.bytes + png.byteLength > maxBytes
  )
    throw new BrowserFailure({ category: "screenshot-limit" })
  try {
    assert(validName(id))
    const { LAPEL_ARTIFACTS: destination, LAPEL_BASELINES: baselines } = process.env
    const name = `${id}.png`
    const bytes = Buffer.from(png)
    let receipt: VisualReceipt
    if (control.kind === "expectScreenshot") {
      assert(destination && baselines)
      using source = directory(baselines)
      receipt = measure(id, bytes, true, { ...control, baseline: read(source.base, name) })
    } else {
      assert(control.kind === "screenshot")
      receipt = measure(id, bytes, !!destination)
    }
    assert(parseReceipt(receipt)._tag === "Some")
    if (destination) {
      using out = directory(destination, true)
      const existing = inventory(out.base)
      assert(existing.names.size < maxScreenshots && existing.bytes + bytes.length <= maxBytes)
      write(out.base, new Map([[name, bytes]]))
    }
    // Measure and write synchronously before charging the session. A rejected
    // capture produces no receipt and must leave room for the next case.
    budget.names.add(id)
    budget.bytes += bytes.length
    return receipt
  } catch {
    throw new Error("Could not verify the screenshot")
  }
}

function indexed(receipts: readonly VisualReceipt[]) {
  assert(receipts.length <= maxScreenshots)
  const files = new Map<string, VisualReceipt>()
  let total = 0
  for (const receipt of receipts) {
    assert(parseReceipt(receipt)._tag === "Some")
    const name = `${receipt.id}.png`
    assert(!files.has(name))
    files.set(name, receipt)
    total += receipt.bytes
    assert(total <= maxBytes)
  }
  return files
}

export function collectVisuals(receipts: readonly TestReceipt[]): VisualReceipt[] {
  try {
    const visuals: VisualReceipt[] = []
    for (const { scenarios, failures } of receipts) {
      for (const { steps } of scenarios ?? []) {
        for (const { visual } of steps) if (visual) visuals.push(visual)
      }
      for (const { visual } of failures ?? []) if (visual) visuals.push(visual)
    }
    return [...indexed(visuals).values()]
  } catch {
    throw new Error("Invalid screenshot receipts")
  }
}

// Snapshot the complete, bounded input before creating any output. Only verified
// bytes are materialized, never a path, permission or link supplied by the guest.
function transfer(
  from: string,
  to: string,
  receipts?: readonly VisualReceipt[],
  baselines?: string,
  interrupted = false,
) {
  using source = directory(from)
  const { names } = inventory(source.base)
  const expected = receipts && indexed(receipts)
  using baseline = baselines ? directory(baselines) : undefined
  const files = new Map<string, Buffer>()
  let total = 0
  for (const name of names) {
    const bytes = read(source.base, name)
    total += bytes.length
    assert(total <= maxBytes)
    if (expected) {
      const receipt = expected.get(name)
      // The driver can finish a capture just before a scenario fails or times
      // out. Validate such leftovers too, but never copy them to the host output.
      if (!receipt && interrupted) {
        decodeScreenshot(bytes)
        continue
      }
      assert(receipt?.persisted && receipt.bytes === bytes.length)
      const { id, threshold, maxDiffPixels } = receipt
      if (receipt.baselineSha256 !== undefined) {
        assert(baseline && threshold !== undefined && maxDiffPixels !== undefined)
        const comparison = { baseline: read(baseline.base, name), threshold, maxDiffPixels }
        assert.deepEqual(receipt, measure(id, bytes, true, comparison))
      } else {
        assert.deepEqual(receipt, measure(id, bytes, true))
      }
    } else {
      decodeScreenshot(bytes)
    }
    files.set(name, bytes)
  }
  assert(!expected || expected.size === files.size)
  using output = directory(to, true)
  assert(!inventory(output.base).names.size)
  write(output.base, files)
}

export async function stageBaselines(from: string, to: string): Promise<void> {
  try {
    transfer(from, to)
  } catch {
    throw new Error("Cannot stage screenshot baselines")
  }
}

export async function exportVisuals(
  from: string,
  to: string,
  receipts: readonly VisualReceipt[],
  baselines?: string,
  results?: readonly TestReceipt[],
): Promise<void> {
  try {
    if (results) assert.deepEqual(collectVisuals(results), receipts)
    const interrupted = results?.some(({ scenarios }) =>
      scenarios?.some(({ status }) => status === "failed" || status === "blocked"),
    )
    transfer(from, to, receipts, baselines, interrupted)
  } catch {
    throw new Error("Cannot verify the runner's screenshots")
  }
}
