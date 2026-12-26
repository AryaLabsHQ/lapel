import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createContext, Script } from "node:vm"
import { Effect } from "effect"
import { agentProject } from "../../../../tests/agent-project.ts"
import { build } from "../../src/build/index.ts"
import { load } from "../../src/cli/load.ts"
import { safariFixture } from "../../src/cli/safari/fixture.ts"
import { safariTraces } from "../../src/cli/safari/trace.ts"
import type { TraceEvent } from "../../src/cli/trace-protocol.ts"

const revision = "1".repeat(64)
const origin = "safari-web-extension://a-test-extension"
const root: TraceEvent = {
  revision,
  host: "worker",
  trace: "a".repeat(32),
  kind: "binding",
  id: "Binding/Copy",
  event: "started",
  root: true,
}

test("SafariDriver cannot supply toolbar evidence", async () => {
  await expect(safariFixture()).rejects.toMatchObject({
    fields: { target: "safari", phase: "test", code: "LAPEL_SAFARI_TOOLBAR" },
  })
})

test("only same-extension content metadata travels through the authenticated Safari relay", async () => {
  await using sink = safariTraces()
  await using other = safariTraces()
  expect(() => sink.last()).toThrow(/authenticated Safari/)
  const entry = join(import.meta.dir, "safari-world.ts")
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "iife",
    files: {
      [entry]: `
        import { safariTrace, safariContentTrace } from "../../src/browser/safari-trace.ts"
        safariTrace(session, true)(root)
        safariContentTrace(child)
      `,
    },
  })
  const script = result.outputs[0]
  if (!script) throw new Error("Missing Safari world")
  const packets: Request[] = []
  const first = Promise.withResolvers<Request>()
  const second = Promise.withResolvers<Request>()
  const third = Promise.withResolvers<Request>()
  const child: TraceEvent = {
    host: "content",
    revision,
    trace: root.trace,
    id: "Page/Copy",
    kind: "action",
    event: "started",
  }
  const runtime = {
    id: "trusted",
    onMessage: {
      addListener(listener: (msg: unknown, sender: { id: string; tab?: { id: number } }) => void) {
        receive = listener
      },
    },
    async sendMessage(message: unknown) {
      observation = message
    },
  }
  let receive: Parameters<typeof runtime.onMessage.addListener>[0] | undefined
  let observation: unknown
  new Script(await script.text()).runInContext(
    createContext({
      session: sink.nonce,
      browser: { runtime },
      atob,
      crypto,
      // Simulate a monotonic clock paused during sleep while wall time advanced.
      performance: { timeOrigin: Date.now() - 60_000, now: () => 0 },
      TextEncoder,
      root,
      child,
      fetch: async (url: string, init: RequestInit) => {
        const packet = new Request(url, init)
        packets.push(packet)
        if (packets.length === 1) first.resolve(packet)
        else if (packets.length === 2) second.resolve(packet)
        else third.resolve(packet)
        return new Response(null, { status: 204 })
      },
    }),
  )
  if (!receive || !observation || typeof observation !== "object") throw new Error("Missing relay")
  const packet = await first.promise
  const [port, key] = sink.nonce.split(":")
  expect(packet.url).toBe(`http://127.0.0.1:${port}/trace`)
  expect(packet.method).toBe("POST")
  const body = new Uint8Array(await packet.arrayBuffer())
  if (!key) throw new Error("Missing session key")
  expect(JSON.stringify(observation)).not.toContain(key)
  for (const value of [revision, root.id, root.trace, key]) {
    expect(Buffer.from(body).toString()).not.toContain(value)
  }
  const post = (url: string, data: Uint8Array<ArrayBuffer>, sender = origin) =>
    fetch(url, { method: "POST", body: data, headers: { origin: sender }, proxy: false })
  expect((await post(packet.url, body, "https://page.example")).status).toBe(403)
  await post(packet.url, body.slice(0, -1))
  await post(packet.url, new TextEncoder().encode(JSON.stringify(root)))
  await post(`http://127.0.0.1:${other.nonce.split(":")[0]}/trace`, body)
  expect(sink.contexts()).toEqual([])
  expect(other.contexts()).toEqual([])
  await post(packet.url, body)
  expect(sink.last()?.events).toEqual([root])

  const sender = { id: runtime.id, tab: { id: 1 } }
  receive(observation, { ...sender, id: "foreign" })
  receive(observation, { id: runtime.id })
  receive({ ...observation, data: root }, sender)
  receive({ ...observation, data: { ...child, url: "private" } }, sender)
  receive(observation, sender)
  const forwarded = new Uint8Array(await (await second.promise).arrayBuffer())
  await post(packet.url, forwarded)
  await post(packet.url, forwarded)
  expect(sink.last()?.events).toEqual([root, child])
  expect(packets).toHaveLength(2)

  // A static invocation starts an independent action, unlike a popup request.
  const direct = { ...child, trace: "b".repeat(32), root: true } as const
  receive({ ...observation, data: direct, time: Date.now() + 1 }, sender)
  await post(packet.url, new Uint8Array(await (await third.promise).arrayBuffer()))
  expect(sink.last()?.events).toEqual([direct])
})

test("Safari dev keys stay in extension hosts and traces add no release code or permissions", async () => {
  using project = agentProject()
  const outdir = join(project.path, "dist-safari")
  const options = { outdir, publicDir: join(project.path, "public"), target: "safari" } as const
  const extension = await Effect.runPromise(load(join(project.path, "extension.ts")))
  const production = await Effect.runPromise(build(extension, options))
  const read = (file: string) => readFileSync(join(outdir, file), "utf8")
  const hosts = ["worker.js", "popup.js"]
  const contents = production.scripts.map((script) => script.file)
  const invocations = [...production.commands, ...production.menus].map((route) => route.invocation)
  const page = "content/invoke/Page/CopyPage.js"
  const selection = "content/invoke/Page/CopySelection.js"
  expect(invocations).toEqual([page, page, selection])
  const scripts = [page, selection].map((file) => [file, read(file)] as const)
  expect(contents.length).toBeGreaterThan(0)
  for (const file of [...hosts, ...contents, page, selection])
    expect(read(file)).not.toMatch(/__LAPEL_|lapel\/SafariObservation|http:\/\/127\.0\.0\.1:/)
  await using sink = safariTraces()
  const dev = await Effect.runPromise(
    build(extension, {
      ...options,
      devRevision: revision,
      devTraceNonce: sink.nonce,
    }),
  )
  expect(dev.manifest).toEqual(production.manifest)
  for (const [file, source] of scripts) {
    expect(read(file)).toEqual(source)
    expect(read("worker.js")).toContain(file)
  }
  for (const file of hosts) expect(read(file)).toContain(sink.nonce)
  for (const file of contents) {
    const text = read(file)
    expect(text).toContain("lapel/SafariObservation")
    expect(text).not.toContain(sink.nonce)
    expect(text).not.toContain("http://127.0.0.1:")
  }
})
