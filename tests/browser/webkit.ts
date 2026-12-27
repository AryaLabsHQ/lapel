// Supplemental WebKit observations only. Never produce a Lapel verification receipt.
import { lstatSync, mkdtempDisposableSync, readdirSync, readFileSync, statSync } from "node:fs"
import { networkInterfaces, tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import * as Schema from "effect/Schema"
import { readOutput } from "../../packages/lapel/src/build/output.ts"
import { digest, sourceRevision } from "../../packages/lapel/src/cli/revision.ts"
import { buildZip, extract } from "../../packages/lapel/src/cli/verify.ts"
import { toolchain } from "../../packages/lapel/src/cli/verify-inputs.ts"
import { hostSourceSha256 } from "./webkit-build.ts"

const engine = { engine: "WKWebExtensionController", safariCredit: false } as const
const flows = [
  "control",
  "shortcut",
  "popup",
  "picker",
  "page",
  "selection",
  "frame",
  "frame-selection",
] as const
type Flow = (typeof flows)[number]
const decodeFlow = Schema.decodeUnknownSync(Schema.Literals(flows))
const policy = {
  isolation:
    "Opted-in VirtualMac console user with a private marker, no network state and loopback fixtures.",
  permissions: "Host grants declared permissions and approves activeTab on a trigger.",
  shortcut:
    "The host intercepts a tagged key posted to its own process, checks the command and calls WebKit’s performCommandForEvent: method.",
  pointer:
    "Synthetic input. The host collects a tagged Core Graphics down/up pair, validates the target and dispatches one AppKit pair to that fixture window.",
  popup: "The host opens and dismisses WebKit’s action view in its own panel.",
  menu: "The host opens the menu with a routed right-click and activates the item programmatically.",
  selection: "Fixture selects text on load.",
  archive: "Files expanded from the digest-checked production ZIP.",
}

const trail = "<title>Trail</title><h2>Ridge</h2><p>Start <em>early</em>.</p>"
const notebook = "<title>Notebook</title><h2>Day two</h2><p>Pack <strong>water</strong>.</p>"
const frames = `<title>Parent</title><p>Parent text</p>
  <iframe srcdoc="<title>Sibling</title><p>Sibling text</p>"></iframe>
  <iframe id="notes" width="400" height="200" srcdoc="${notebook}"></iframe>`
// evaluateJavaScript can introduce a gesture. Set up only the intended selection on load.
const select = (target: string) => `<script>addEventListener("load", () => {
  const view = ${target}
  view.focus()
  view.getSelection().selectAllChildren(view.document.querySelector("p"))
})</script>`
const fixtures: Record<Flow, [expected: string, first: string, next?: string]> = {
  control: ["", trail],
  shortcut: ["## Ridge\n\nStart _early_.", trail],
  popup: [
    "## Night hike",
    "<title>Journal</title><h2>Night hike</h2>",
    "<title>Next page</title><h2>Unrelated</h2>",
  ],
  picker: [
    "[Find the trail](/map)",
    '<title>Routes</title><a href="/map"><span id="label">Find the trail</span></a>',
  ],
  page: [
    "## New route",
    "<title>Before</title><h2>Old route</h2>",
    "<title>After</title><h2>New route</h2>",
  ],
  selection: ["Pack **water**.", notebook + select("window")],
  frame: ["## Day two\n\nPack **water**.", frames],
  "frame-selection": [
    "Pack **water**.",
    frames + select('document.querySelector("#notes").contentWindow'),
  ],
}

const flag = Schema.optionalKey(Schema.Boolean)
const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    flow: Schema.Literals(flows),
    engine: Schema.Literal(engine.engine),
    safariCredit: Schema.Literal(false),
    hostSourceSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    webkit: Schema.String.check(Schema.isPattern(/^\d+(\.\d+){1,8}$/)),
    status: Schema.Literals(["observed", "blocked", "failed"]),
    reason: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/)),
    accessBefore: Schema.Boolean,
    accessAfter: Schema.Boolean,
    clipboardChanged: Schema.Boolean,
    clipboardMatched: Schema.Boolean,
    pointerPairs: Schema.Literals([0, 1, 2]),
    trigger: Schema.Literals(["none", "key", "action", "menu"]),
    keyHandled: flag,
    previewMatched: flag,
    restored: flag,
    pickerAttached: flag,
    pickerRemoved: flag,
    labelRemains: flag,
    menuFound: flag,
    navigated: flag,
  }),
  { onExcessProperty: "error" },
)

function matches(o: ReturnType<typeof decode>) {
  if (o.reason !== "ok" || o.accessBefore) return false
  if (o.flow === "control")
    return (
      o.trigger === "none" &&
      o.pointerPairs === 0 &&
      !o.accessAfter &&
      !o.clipboardChanged &&
      !o.clipboardMatched
    )
  if (!o.accessAfter || !o.clipboardChanged || !o.clipboardMatched) return false
  switch (o.flow) {
    case "shortcut":
      return o.trigger === "key" && o.pointerPairs === 0 && o.keyHandled
    case "popup":
      return (
        o.trigger === "action" &&
        o.pointerPairs === 1 &&
        o.previewMatched &&
        o.navigated &&
        o.restored
      )
    case "picker":
      return (
        o.trigger === "action" &&
        o.pointerPairs === 2 &&
        o.pickerAttached &&
        o.pickerRemoved &&
        o.labelRemains
      )
    default:
      return (
        o.trigger === "menu" &&
        o.pointerPairs === 1 &&
        o.menuFound &&
        (o.flow !== "page" || o.navigated)
      )
  }
}

let phase = "guest-opt-in-required"
function requireCheck(ok: unknown): asserts ok {
  if (!ok) throw new Error(phase)
}

function system(command: string[], pattern: RegExp) {
  const result = Bun.spawnSync(command, { timeout: 3000, stderr: "ignore" })
  const value = result.stdout.toString().trim()
  requireCheck(result.success && pattern.test(value))
  return value
}

function guest() {
  phase = "guest-console"
  const uid = process.getuid?.()
  requireCheck(process.platform === "darwin" && uid && statSync("/dev/console").uid === uid)
  phase = "guest-marker"
  const marker = lstatSync("/tmp/lapel-safari-test-guest")
  requireCheck(
    marker.isFile() && marker.nlink === 1 && marker.uid === uid && (marker.mode & 0o777) === 0o600,
  )
  phase = "guest-network"
  // Offline macOS maintains link-local addresses on dormant utun interfaces.
  // Refuse any active network state, even when a tunnel has only that address.
  system(["/usr/sbin/scutil", "--nwi"], /No IPv4 states found[\s\S]*No IPv6 states found/)
  const interfaces = networkInterfaces()
  requireCheck(interfaces.lo0?.some((ip) => ip.internal && ip.address === "127.0.0.1"))
  for (const [name, addresses] of Object.entries(interfaces)) {
    requireCheck(
      addresses?.every(
        (ip) =>
          ip.internal ||
          (/^utun\d+$/.test(name) && ip.family === "IPv6" && /^fe80:/i.test(ip.address)),
      ),
    )
  }
  phase = "guest-model"
  return system(["/usr/sbin/sysctl", "-n", "hw.model"], /^VirtualMac\d+,\d+$/)
}

function auditHelper(helper: string, expected: string) {
  phase = "helper-provenance"
  const file = lstatSync(helper)
  requireCheck(
    file.isFile() &&
      (file.uid === process.getuid?.() || file.uid === 0) &&
      !(file.mode & 0o022) &&
      digest(readFileSync(helper)) === expected,
  )
}

async function run(helper: string, unpacked: string, flow: Flow, source: string) {
  const [expected, first, next] = fixtures[flow]
  const pages = new Map<string, string>()
  for (const body of next ? [first, next] : [first]) pages.set(`/${crypto.randomUUID()}`, body)
  const visited = new Set<string>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    development: false,
    fetch(request) {
      const path = new URL(request.url).pathname
      const page = pages.get(path)
      if (!page || request.method !== "GET") return new Response(null, { status: 404 })
      visited.add(path)
      return new Response(`<!doctype html>${page}`, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      })
    },
  })
  try {
    const urls = [...pages.keys()].map((path) => new URL(path, server.url).href)
    const child = Bun.spawn([helper, "--isolated-guest", unpacked, flow, expected, ...urls], {
      stdin: "ignore",
      stderr: "ignore",
      stdout: "pipe",
      timeout: 35_000,
      killSignal: "SIGKILL",
    })
    const stop = () => {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    }
    const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const
    for (const signal of signals) process.once(signal, stop)
    try {
      const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()])
      requireCheck(!child.signalCode && output.length < 4096)
      const result = decode(JSON.parse(output))
      phase = "helper-source-mismatch"
      requireCheck(result.hostSourceSha256 === source && hostSourceSha256() === source)
      phase = `host-${flow}`
      requireCheck(
        result.flow === flow && code === { observed: 0, failed: 1, blocked: 2 }[result.status],
      )
      // Once the menu is tracked, absent or unusable items are product results.
      // Only the two srcdoc probes have a known unavailable menu.
      if (result.status === "blocked") {
        if (["menu-absent", "menu-item-disabled", "ambiguous-menu-item"].includes(result.reason))
          return { ...result, status: "failed" }
        if (result.reason === "subframe-menu-absent")
          requireCheck(
            (flow === "frame" || flow === "frame-selection") &&
              result.trigger === "menu" &&
              result.pointerPairs === 1 &&
              result.menuFound === false &&
              visited.size === pages.size,
          )
      }
      if (result.status !== "observed") return result
      const passed = visited.size === pages.size && matches(result)
      return {
        ...result,
        status: passed ? "passed" : "failed",
        reason: passed ? "ok" : "observation-mismatch",
      }
    } finally {
      for (const signal of signals) process.off(signal, stop)
      stop()
      await child.exited
    }
  } finally {
    await server.stop(true)
  }
}

async function main() {
  const [optIn, helper, ...args] = process.argv.slice(2)
  const hostSha256 = process.env.LAPEL_WEBKIT_HOST_SHA256
  requireCheck(optIn === "--isolated-guest" && helper && isAbsolute(helper))
  const model = guest()
  phase = "invalid-flow"
  const selected = args.length ? args.map((arg) => decodeFlow(arg)) : flows
  requireCheck(new Set(selected).size === selected.length)
  phase = "helper-provenance"
  requireCheck(hostSha256 && /^[a-f0-9]{64}$/.test(hostSha256))
  auditHelper(helper, hostSha256)
  const entry = resolve(import.meta.dir, "../../examples/markdown-it/extension.ts")
  const provenance = {
    model,
    arch: process.arch,
    toolchain: toolchain(entry),
    macOS: system(["/usr/bin/sw_vers", "-productVersion"], /^\d+(\.\d+){1,2}$/),
    build: system(["/usr/bin/sw_vers", "-buildVersion"], /^\d+[A-Z]\d+[a-z]?$/),
    hostSha256,
    hostSourceSha256: hostSourceSha256(),
    runnerSha256: digest(readFileSync(import.meta.path)),
  }
  phase = "production-archive"
  using temp = mkdtempDisposableSync(join(tmpdir(), "lapel-webkit-"))
  const outdir = join(temp.path, "bundle")
  const unpacked = join(temp.path, "unpacked")
  const revision = sourceRevision(entry)
  await buildZip(entry, "safari", outdir)
  const artifact = await extract(temp.path, outdir, unpacked)
  const files = readOutput(outdir)
  const archive = join(temp.path, `bundle-${artifact.sha256.slice(0, 12)}.zip`)
  const verifyFiles = () => {
    phase = "artifact-changed"
    requireCheck(sourceRevision(entry) === revision)
    requireCheck(digest(readFileSync(archive)) === artifact.sha256)
    let count = 0
    for (const item of readdirSync(unpacked, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) continue
      requireCheck(item.isFile())
      count++
    }
    requireCheck(count === files.size)
    for (const [file, data] of files) requireCheck(readFileSync(join(unpacked, file)).equals(data))
  }
  verifyFiles()
  const observations = []
  for (const flow of selected) {
    guest()
    auditHelper(helper, hostSha256)
    phase = `host-${flow}`
    observations.push(await run(helper, unpacked, flow, provenance.hostSourceSha256))
    verifyFiles()
  }
  phase = "inconsistent-webkit"
  requireCheck(new Set(observations.map((o) => o.webkit)).size === 1)
  const status = observations.some((o) => o.status === "failed")
    ? "failed"
    : observations.some((o) => o.status === "blocked")
      ? "blocked"
      : "passed"
  console.log(
    JSON.stringify({ ...engine, policy, provenance, revision, artifact, observations, status }),
  )
  process.exitCode = { passed: 0, failed: 1, blocked: 2 }[status]
}

try {
  await main()
} catch {
  const blocked = phase.startsWith("guest-")
  console.log(JSON.stringify({ ...engine, status: blocked ? "blocked" : "failed", reason: phase }))
  process.exitCode = blocked ? 2 : 1
}
