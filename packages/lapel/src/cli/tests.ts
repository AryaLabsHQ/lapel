import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Schema } from "effect"
import type { BrowserContext } from "playwright"
import { ChromeFixture, testLayers } from "../testing.ts"
import { Diagnostic, TestRef } from "./protocol.ts"
import { clipboard, runFixture } from "./test-chrome.ts"

const Layer = Schema.Literals(testLayers)
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const TestReceipt = Schema.Struct({
  id: Schema.String,
  layer: Layer,
  revision: Schema.String,
  attempted: Count,
  passed: Count,
  failed: Count,
  failedCases: Schema.Array(Schema.Int.check(Schema.isGreaterThan(0))),
  stale: Schema.Boolean,
  clipboard: Schema.optionalKey(Schema.Literals(["fixture", "system"])),
  clipboardAttempts: Schema.optionalKey(Schema.NullOr(Count)),
})
export type TestReceipt = typeof TestReceipt.Type

interface Selection {
  readonly entry: string
  readonly revision: string
  readonly layer: string
  readonly id: string
}

export function invalidCatalog() {
  return new Diagnostic({
    code: "InvalidTestCatalog",
    phase: "test",
    source: "lapel.tests.ts",
    message: "Could not load or finish the registered tests.",
    next: "Check the default array export, target selections, resource IDs, local source URLs and scoped Effects.",
  })
}

// Fresh imports on every invocation, including when the long-lived dev process
// runs a new fixture. Only the typed IPC result can enter the response.
async function catalog(entry: string, ...args: string[]) {
  const path = resolve(dirname(entry), "lapel.tests.ts")
  if (!existsSync(path)) return []
  const messages: unknown[] = []
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(import.meta.dir, "test-worker.ts"), path, ...args],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 30_000,
      ipc: (message) => messages.push(message),
    },
  )
  if ((await child.exited) !== 0 || messages.length !== 1) {
    throw invalidCatalog()
  }
  return messages[0]
}

export async function testRefs(entry: string): Promise<readonly TestRef[]> {
  return Schema.decodeUnknownSync(Schema.Array(TestRef))(await catalog(entry))
}

export function receipt(selection: Selection, results: readonly boolean[]): TestReceipt {
  if (!results.length) {
    throw new Diagnostic({
      code: "NoMatchingTests",
      phase: "test",
      message: "No registered tests match this resource and layer.",
      next: "Use inspect to list registered tests or add a case in lapel.tests.ts.",
    })
  }
  const { id, revision } = selection
  const layer = Schema.decodeUnknownSync(Layer)(selection.layer)
  const failedCases = results.flatMap((ok, index) => (ok ? [] : [index + 1]))
  return {
    id,
    layer,
    revision,
    attempted: results.length,
    passed: results.length - failedCases.length,
    failed: failedCases.length,
    failedCases,
    stale: false,
  }
}

export async function runTests(selection: Selection): Promise<TestReceipt> {
  const { entry, id, layer, revision } = selection
  if (layer === "chrome") {
    const { requestChrome } = await import("./dev/client.ts")
    return requestChrome(entry, revision, id)
  }
  const results = Schema.decodeUnknownSync(Schema.Array(Schema.Boolean))(
    await catalog(entry, id, layer),
  )
  return receipt(selection, results)
}

export async function runChrome({
  entry,
  revision,
  id,
  context,
  extensionId,
  dev = false,
}: Omit<Selection, "layer"> & {
  context: BrowserContext
  extensionId: string
  dev?: boolean
}): Promise<TestReceipt> {
  const fixtures = Schema.decodeUnknownSync(Schema.Array(ChromeFixture))(
    await catalog(entry, id, "chrome"),
  )
  const results = []
  for (const fixture of fixtures) {
    results.push(
      await runFixture(context, extensionId, fixture, dev ? revision : null).catch(() => null),
    )
  }
  return {
    ...receipt(
      { entry, id, revision, layer: "chrome" },
      results.map((result) => result?.passed === true),
    ),
    stale: results.some((result) => result?.stale),
    clipboard,
    clipboardAttempts: results.includes(null)
      ? null
      : results.reduce((sum, result) => sum + (result?.attempts ?? 0), 0),
  }
}
