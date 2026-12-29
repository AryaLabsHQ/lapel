import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect, Exit, Fiber, Scope } from "effect"
import { connect } from "../../src/browser/compute.ts"
import { Highlighter } from "./resources.ts"

/** The packaged worker runs in a real thread. Only its address differs from the browser's. */
const temp = mkdtempDisposableSync(join(import.meta.dir, "worker-"))
const file = join(temp.path, "dist/compute/Highlighter.js")
beforeAll(async () => {
  const definition = Extension.make("Demo", { name: "Demo", version: "1" }, Highlighter)
  await Effect.runPromise(
    build(Extension.at(definition, import.meta.url), { outdir: join(temp.path, "dist") }),
  )
})
afterAll(() => temp[Symbol.dispose]())

const run = <A, E>(
  use: (send: ReturnType<typeof connect>, scope: Scope.Closeable) => Effect.Effect<A, E>,
  path = file,
) =>
  Effect.runPromise(
    Effect.acquireUseRelease(
      Scope.make(),
      (scope) => use(connect(path, "Highlighter", scope), scope),
      (scope) => Scope.close(scope, Exit.void),
    ).pipe(Effect.timeout("10 seconds")),
  )

test("replies are encoded by the worker and matched to their calls", () =>
  run((send) =>
    Effect.gen(function* () {
      const [first, second, long] = yield* Effect.all(
        [
          send("Highlighter/highlight", { code: "const" }),
          send("Highlighter/highlight", { code: '"text"' }),
          send("Highlighter/highlight", { code: " ".repeat(1_000_001) }),
        ],
        { concurrency: "unbounded" },
      )
      expect(first).toEqual({ _tag: "Success", value: [{ from: 0, to: 5, kind: "keyword" }] })
      expect(second).toEqual({ _tag: "Success", value: [{ from: 0, to: 6, kind: "string" }] })
      expect(long).toEqual({ _tag: "Failure", error: { _tag: "TooLong", limit: 1_000_000 } })
    }),
  ))

test("a bad payload, an unknown action and a defect answer without private detail", () =>
  run((send) =>
    Effect.gen(function* () {
      for (const [action, payload] of [
        ["Highlighter/highlight", { code: 1 }],
        ["Highlighter/highlight", { code: "", extra: true }],
        ["Highlighter/missing", {}],
        ["Highlighter/fail", "die"],
      ] as const) {
        const reply = yield* send(action, payload)
        expect(reply).toMatchObject({ _tag: "Defect" })
        expect(JSON.stringify(reply)).not.toContain("private detail")
      }
    }),
  ))

test("interrupting a call interrupts its handler and leaves others running", () =>
  run((send) =>
    Effect.gen(function* () {
      const other = yield* Effect.forkDetach(send("Highlighter/wait", null))
      const abandoned = yield* Effect.forkDetach(send("Highlighter/wait", null))
      yield* send("Highlighter/interruptions", null)
      yield* Fiber.interrupt(abandoned)
      expect(yield* send("Highlighter/interruptions", null)).toEqual({ _tag: "Success", value: 1 })
      expect(other.pollUnsafe()).toBeUndefined()
      yield* Fiber.interrupt(other)
      expect(yield* send("Highlighter/interruptions", null)).toEqual({ _tag: "Success", value: 2 })
    }),
  ))

test("a crash fails every call in flight once and the next call starts again", () =>
  run((send) =>
    Effect.gen(function* () {
      const waiting = yield* Effect.forkDetach(send("Highlighter/wait", null))
      yield* send("Highlighter/interruptions", null)
      expect(yield* Effect.flip(send("Highlighter/fail", "crash"))).toBe("Stopped")
      expect(yield* Effect.flip(Fiber.join(waiting))).toBe("Stopped")
      expect(yield* send("Highlighter/interruptions", null)).toEqual({ _tag: "Success", value: 0 })
    }),
  ))

test("closing the page's Scope stops the worker and refuses later calls", () =>
  run((send, scope) =>
    Effect.gen(function* () {
      const waiting = yield* Effect.forkDetach(send("Highlighter/wait", null))
      yield* send("Highlighter/interruptions", null)
      yield* Scope.close(scope, Exit.void)
      expect(yield* Effect.flip(Fiber.join(waiting))).toBe("Stopped")
      expect(yield* Effect.flip(send("Highlighter/interruptions", null))).toBe("Stopped")
    }),
  ))

test("a missing file or a malformed answer fails the call instead of leaving it waiting", async () => {
  await run(
    (send) => Effect.map(Effect.flip(send("x", null)), (error) => expect(error).toBe("Stopped")),
    join(temp.path, "missing.js"),
  )
  const broken = join(temp.path, "broken.js")
  writeFileSync(broken, 'self.onmessage = () => self.postMessage({ id: "0", reply: 1 })')
  await run(
    (send) => Effect.map(Effect.flip(send("x", null)), (error) => expect(error).toBe("Stopped")),
    broken,
  )
})

test("a malformed reply stops the worker for every call and the next one starts again", async () => {
  const broken = join(temp.path, "malformed.js")
  writeFileSync(
    broken,
    `let calls = 0
    self.onmessage = ({ data: { id, action } }) => {
      calls++
      if (action === "count") self.postMessage({ id, reply: { _tag: "Success", value: calls } })
      if (action === "malformed") self.postMessage({ id, reply: null })
    }`,
  )
  await run(
    (send) =>
      Effect.gen(function* () {
        const waiting = yield* Effect.forkDetach(send("wait", null), { startImmediately: true })
        expect(yield* send("count", null)).toEqual({ _tag: "Success", value: 2 })
        expect(yield* Effect.flip(send("malformed", null))).toBe("Stopped")
        expect(yield* Effect.flip(Fiber.join(waiting))).toBe("Stopped")
        expect(yield* send("count", null)).toEqual({ _tag: "Success", value: 1 })
      }),
    broken,
  )
})
