import { expect, spyOn, test } from "bun:test"
import { mkdtempDisposableSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Option, Schema } from "effect"
import { Command, Component, MessageLog, UiSchema } from "effect/ui"
import { TestHost } from "effect/ui/testing"
import { agentProject } from "../../../../tests/agent-project.ts"
import { invokeLocal } from "../../src/browser/invoke.ts"
import { installTrace } from "../../src/browser/trace.ts"
import { build } from "../../src/build/index.ts"
import { listen } from "../../src/cli/dev/ipc.ts"
import { load } from "../../src/cli/load.ts"
import { lastTrace, traceBuffer } from "../../src/cli/trace.ts"
import { maxTraceEvents, TraceReport, tracePrefix } from "../../src/cli/trace-protocol.ts"
import { Reply, Request } from "../../src/protocol.ts"
import table from "../panel/page.ts"
import { Page } from "../panel/resources.ts"

const revision = "1".repeat(64)
const secret = "PRIVATE_CANARY"
function capture() {
  const buffer = traceBuffer()
  const lines: string[] = []
  const write = spyOn(console, "debug").mockImplementation((line: string) => {
    lines.push(line)
    buffer.record(JSON.parse(line.slice(tracePrefix.length)), lines.length)
  })
  return { buffer, lines, [Symbol.dispose]: () => write.mockRestore() }
}

test("native command, nested effects and a partial save share a trace without logging user data", async () => {
  using observation = capture()
  const trace = installTrace({ host: "popup", revision }, ["Panel/CopyPage"], MessageLog.MessageLog)
  const content = installTrace({ host: "content", revision })
  const clip = { title: secret, url: `https://example.test/${secret}`, markdown: secret }
  let attempts = 0
  const M = UiSchema.TaggedEnum({
    ClickedCopy: {},
    Copied: { saved: Schema.Boolean, clip: Schema.Json },
  })
  const Copy = Command.make("Panel/CopyPage", {}, () =>
    Effect.gen(function* () {
      const request = yield* trace.request(Request.make({ action: "Page/ReadPage", payload: clip }))
      const wire = Option.getOrThrow(content.receive(request))
      const response = yield* trace.observe(
        "rpc",
        request.request.action,
        content.action(
          wire.trace,
          wire.request.action,
          Effect.succeed(Reply.cases.Success.make({ value: clip })),
        ),
      )
      yield* trace.observe(
        "binding",
        "Clipboard/write",
        Effect.sync(() => {
          trace.clipboardAttempt()
          attempts++
        }),
      )
      const saved = yield* trace
        .observe(
          "binding",
          "Storage/lastClip/write",
          Effect.fail({
            _tag: "StorageError",
            key: secret,
            reason: "WriteFailed",
            cause: new Error(secret),
          }),
        )
        .pipe(Effect.isSuccess)
      return M.Copied({ saved, clip: response })
    }),
  )
  const panel = Component.define({ name: "Panel", model: Schema.String, message: M }).make({
    init: () => secret,
    update: {
      ClickedCopy: ($) => $.run(Copy.make()),
      Copied: ($, message) => (message.saved ? $.model : "partial"),
    },
    view: (h, m) => h.el("span").children(m),
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* trace.popup(TestHost.mount(panel, {}))
      root.send(M.ClickedCopy())
      yield* TestHost.settle
      expect(root.text()).toBe("partial")
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
  )
  expect(attempts).toBe(1)
  const report = observation.buffer.last()
  expect(report?.events.map(({ event, id, host }) => [host, event, id])).toEqual([
    ["popup", "input", "ClickedCopy"],
    ["popup", "started", "Panel/CopyPage"],
    ["popup", "started", "Page/ReadPage"],
    ["content", "started", "Page/ReadPage"],
    ["content", "ok", "Page/ReadPage"],
    ["popup", "ok", "Page/ReadPage"],
    ["popup", "started", "Clipboard/write"],
    ["popup", "attempt", "Clipboard/write"],
    ["popup", "ok", "Clipboard/write"],
    ["popup", "started", "Storage/lastClip/write"],
    ["popup", "failed", "Storage/lastClip/write"],
    ["popup", "message", "Copied"],
    ["popup", "settled", "Panel/CopyPage"],
  ])
  expect(report?.events.find((e) => e.event === "failed")?.reason).toBe("WriteFailed")
  expect(report?.events.find((e) => e.event === "message")?.saved).toBe(false)
  expect(observation.lines.join("")).not.toContain(secret)
})

test("a sibling runs through its own endpoint without a document RPC", async () => {
  using observation = capture()
  const previous = Object.getOwnPropertyDescriptor(globalThis, "__LAPEL_TRACE__")
  const action = table.actions[Page.Read.id]
  if (!action) throw new Error("Missing Read action")
  const endpoints = new Map([[Page.Read.id, action.endpoint([])]])
  try {
    globalThis.__LAPEL_TRACE__ = installTrace({ host: "content", revision })
    const value = await Effect.runPromise(invokeLocal(Page.Read.rpc, endpoints, undefined))
    expect(value).toBe("private page implementation")
    expect(observation.lines.join("")).not.toContain(value)
    expect(observation.buffer.last()?.events.map((e) => [e.kind, e.id, e.event])).toEqual([
      ["binding", "Page/Read", "started"],
      ["binding", "Page/Read", "ok"],
    ])
  } finally {
    if (previous) Object.defineProperty(globalThis, "__LAPEL_TRACE__", previous)
    else Reflect.deleteProperty(globalThis, "__LAPEL_TRACE__")
  }
})

test("a slower operation cannot mix its events into the latest command", async () => {
  using observation = capture()
  const trace = installTrace({ host: "popup", revision })
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const first = Effect.runPromise(
    trace.observe(
      "binding",
      "A",
      Effect.promise(() => {
        started.resolve()
        return gate.promise
      }),
    ),
  )
  await started.promise
  for (let i = 0; i < 20; i++)
    await Effect.runPromise(trace.observe("binding", "Other", Effect.void))
  const error = { _tag: "TransportError", stage: "send", cause: new Error(secret) }
  const result = await Effect.runPromise(
    trace
      .observe("binding", "B", trace.observe("rpc", "Page/Read", Effect.fail(error)))
      .pipe(Effect.flip),
  )
  expect(result).toBe(error)
  gate.resolve()
  await first
  const events = observation.buffer.last()?.events
  expect(events?.map((e) => e.id)).toEqual(["B", "Page/Read", "Page/Read", "B"])
  expect(events?.at(-1)?.reason).toBe("send")
  expect(observation.lines.join("")).not.toContain(secret)
})

test("a dev envelope is strict, and arbitrary events and causes stay private", async () => {
  using observation = capture()
  const trace = installTrace({ host: "popup", revision })
  const envelope = await Effect.runPromise(
    trace.request(Request.make({ action: "A", payload: null })),
  )
  for (const malformed of [
    { ...envelope, trace: secret },
    { ...envelope, cause: secret },
    { ...envelope, request: { ...envelope.request, cause: secret } },
  ]) {
    expect(Option.isNone(trace.receive(malformed))).toBe(true)
  }
  await Effect.runPromiseExit(
    trace.observe("binding", "Storage/x/write", Effect.die(new Error(secret))),
  )
  const report = observation.buffer.last()
  expect(report?.events.at(-1)?.reason).toBe("Defect")
  const event = report?.events[0]
  for (const extra of [{ url: secret }, { id: "https://example.test/" }, { reason: secret }]) {
    observation.buffer.record({ ...event, ...extra }, 50)
  }
  expect(observation.buffer.last()).toEqual(report)
  expect(observation.lines.join("")).not.toContain(secret)
})

test("only coherent, bounded operations pass the IPC trace schema", () => {
  const buffer = traceBuffer()
  const trace = "a".repeat(32)
  const start = {
    trace,
    host: "popup",
    kind: "binding",
    event: "started",
    id: "Binding/Copy",
    revision,
    root: true,
  }
  for (const invalid of [
    { event: "ok" },
    { saved: true },
    { reason: "Failure" },
    { event: "attempt" },
    { kind: "message" },
  ])
    buffer.record({ ...start, ...invalid }, 1)
  expect(buffer.last()).toBeNull()
  const child = {
    trace,
    host: "content",
    kind: "action",
    event: "started",
    id: "Page/ReadPage",
    revision: "2".repeat(64),
  }
  for (let i = 0; i < maxTraceEvents + 1; i++) buffer.record(child, i + 2)
  buffer.record(start, 1)
  buffer.record(start, 1000)
  const report = buffer.last()
  expect(report?.truncated).toBe(true)
  expect(report?.events).toHaveLength(maxTraceEvents)
  expect(report?.revision).toBe(revision)
  const valid = Schema.is(TraceReport)
  expect(valid(report)).toBe(true)
  expect(valid({ ...report, events: [start, { ...child, trace: "b".repeat(32) }] })).toBe(false)
  expect(valid({ ...report, events: [child] })).toBe(false)
  expect(valid({ ...report, events: [start, start] })).toBe(false)
})

test("dev tracing changes no permissions, and production builds are byte identical around a dev build", async () => {
  using project = agentProject()
  const outdir = join(project.path, "dist")
  const options = { outdir, publicDir: join(project.path, "public") }
  const extension = await Effect.runPromise(load(join(project.path, "extension.ts")))
  const production = await Effect.runPromise(build(extension, options))
  const bundles = ["worker.js", "popup.js", ...production.scripts.map((script) => script.file)]
  const read = (file: string) => readFileSync(join(outdir, file), "utf8")
  const before = bundles.map(read)
  for (const source of before) expect(source).not.toMatch(/__LAPEL_|lapel:dev:|lapel\/DevRequest/)
  const dev = await Effect.runPromise(build(extension, { ...options, devRevision: revision }))
  expect(dev.manifest).toEqual(production.manifest)
  for (const source of bundles.map(read)) {
    expect(source).toContain(revision)
    expect(source).toContain(tracePrefix)
    expect(source).not.toContain(import.meta.dir)
  }
  await Effect.runPromise(build(extension, options))
  expect(bundles.map(read)).toEqual(before)
})

test("an empty Safari trace retains the selected target in CLI output", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "trace-"))
  const entry = join(tmp.path, "extension.ts")
  const close = await listen(entry, async () => null, "safari")
  try {
    const cli = join(import.meta.dir, "../../src/cli/lapel.ts")
    const child = Bun.spawn(
      [process.execPath, cli, "trace", entry, "--target", "safari", "--last", "--json"],
      { stdout: "pipe", stderr: "inherit" },
    )
    const result = await new Response(child.stdout).json()
    expect(await child.exited).toBe(1)
    expect(result).toMatchObject({
      command: "trace",
      ok: false,
      target: "safari",
      code: "LAPEL_TRACE_EMPTY",
      phase: "trace",
    })
  } finally {
    close()
  }
})

test("the session reports an empty trace, a current one and a retained stale trace after reload", async () => {
  using tmp = mkdtempDisposableSync(join(import.meta.dir, "trace-"))
  const entry = join(tmp.path, "extension.ts")
  using observation = capture()
  let loaded = revision
  const close = await listen(entry, async (command) =>
    command.type === "trace"
      ? observation.buffer.last()
      : {
          source: loaded,
          built: loaded,
          loaded,
          extensionId: "fixture",
          artifactSha256: loaded,
          stale: false,
          contexts: [],
        },
  )
  try {
    await expect(lastTrace(entry)).rejects.toMatchObject({
      fields: { code: "LAPEL_TRACE_EMPTY", target: "chrome" },
    })
    const trace = installTrace({ host: "popup", revision })
    await Effect.runPromise(trace.observe("binding", "A", Effect.void))
    expect((await lastTrace(entry)).stale).toBe(false)
    loaded = "2".repeat(64)
    expect(await lastTrace(entry)).toMatchObject({ revision, stale: true })
  } finally {
    close()
  }
})
