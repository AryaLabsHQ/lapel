import { expect, test } from "bun:test"
import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Test from "@lapeljs/core/browser/testing"
import { build } from "@lapeljs/core/build"
import { Cause, Effect, Exit, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { MessageLog } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Bindings } from "../../src/binding.ts"
import panel, { Commands, component, M, Status } from "./state-popup.ts"
import { Panel, Worker } from "./state-resources.ts"

test("query and mutation participate in the worker graph", async () => {
  const extension = Extension.at(
    Extension.make("Demo", { name: "Demo", version: "1" }, Effect.all([Panel, Worker])),
    import.meta.url,
  )
  using temp = mkdtempDisposableSync(join(import.meta.dir, "state-"))
  const outdir = join(temp.path, "dist")
  const graph = await Effect.runPromise(build(extension, { outdir }))
  const script = await Bun.file(join(outdir, "popup.js")).text()
  expect(script).not.toContain(import.meta.dir)
  expect(script).not.toContain("effect/ui/devtools")
  expect(graph.popup?.commands).toEqual([
    { id: "Panel/Save", bindings: ["Worker/Counter/Set"] },
    { id: "Panel/Status", bindings: ["Worker/Counter/Get"] },
  ])
  expect(graph.bindings).toContainEqual(
    expect.objectContaining({ from: Status.key, operation: "worker-rpc", to: Worker.Get.id }),
  )
})

test("a command waits for its invalidated query in Story and HtmlScene", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const story = yield* Story.make(component, {})
        story
          .loaded("status", Redacted.make(1))
          .send(M.Save())
          .resolve(Commands.Save, M.Result({ text: "saved" }))
        expect(story.model).toBe("saving")
        story.loaded("status", Redacted.make(2)).expectNone()
        expect(story.model).toBe("saved")
        const scene = yield* HtmlScene.make(component, {})
        scene
          .loaded("status", Redacted.make(1))
          .click("Refresh")
          .resolve(Status.refresh(), undefined)
          .loadFailed(
            "status",
            new Browser.TransportError({ stage: "send", action: Worker.Get.id }),
          )
          .expect(Locator.text("Failure 1"))
          .toExist()
          .click("Save")
          .expectNone()
      }),
    ),
  ))

const counter = Effect.fnUntraced(function* () {
  let saved = 1
  const set = (value: number) => {
    saved = value
  }
  const worker = yield* Test.worker(Worker, {
    Get: () => Effect.succeed(saved),
    Set: ({ amount }) =>
      Effect.sync(() => {
        set(amount)
        return true
      }),
  })
  const { play } = yield* Test.popup(panel, { bindings: [worker] })
  yield* play.expect(Locator.text("Success 1")).toExist()
  return { worker, play, set }
})

test("a lost acknowledgement runs one write and reconciles against a fresh read", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { worker, play } = yield* counter()
        yield* worker.dropNextReply(Worker.Set)
        yield* worker.delayNextReply(Worker.Get, "3 seconds")
        yield* play.click("Save")
        expect(play.root.model()).toBe("saving")
        yield* play.click("Save")
        yield* worker.expectCalls(Worker.Set, 1)
        yield* TestClock.adjust("3 seconds")
        yield* play.expect(Locator.text("Success 2")).toExist()
        expect(play.root.model()).toBe("TransportError")
        yield* worker.expectCalls(Worker.Get, 2)
        yield* worker.expectCalls(Worker.Set, 1)
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  ))

test("mutating interrupts an old poll and holds reads until the worker replies", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { worker, play, set } = yield* counter()
        set(99)
        yield* worker.delayNextReply(Worker.Get, "2 seconds")
        yield* play.click("Refresh")
        yield* worker.expectCalls(Worker.Get, 2)
        yield* worker.delayNextReply(Worker.Set, "4 seconds")
        yield* play.click("Save")
        yield* TestClock.adjust("3 seconds")
        yield* play.expect(Locator.text("Success 1")).toExist()
        yield* worker.expectCalls(Worker.Get, 2)
        yield* TestClock.adjust("1 second")
        yield* play.expect(Locator.text("Success 2")).toExist()
        yield* worker.expectCalls(Worker.Get, 3)
        expect(play.root.model()).toBe("2")
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  ))

test("polling doubles up to the limit, keeps the last good value, then resets", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { worker, play, set } = yield* counter()
        yield* worker.dropNextReply(Worker.Get)
        yield* TestClock.adjust("2 seconds")
        yield* play.expect(Locator.text("Failure 1")).toExist()
        set(-1)
        yield* TestClock.adjust(3999)
        yield* worker.expectCalls(Worker.Get, 2)
        yield* TestClock.adjust(1)
        yield* play.expect(Locator.text("Success -1")).toExist()
        yield* TestClock.adjust(7999)
        yield* worker.expectCalls(Worker.Get, 3)
        yield* TestClock.adjust(1)
        yield* worker.expectCalls(Worker.Get, 4)
        set(73826393)
        yield* TestClock.adjust("8 seconds")
        yield* play.expect(Locator.text("Success 73826393")).toExist()
        const history = JSON.stringify(play.root.log().map(MessageLog.makeEncoder().encode))
        expect(history).toContain("~redacted")
        expect(history).not.toContain("73826393")
        yield* TestClock.adjust("2 seconds")
        yield* worker.expectCalls(Worker.Get, 6)
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  ))

test("declaration checks preserve query identity, panel ownership and polling bounds", () => {
  const onDefect = () => M.Result({ text: "defect" })
  const save = Panel.mutation(Worker.Set, {
    invalidates: [Status],
    onSuccess: onDefect,
    onFailure: onDefect,
  })
  const alias = Browser.Popup("Panel", { title: "Another", entry: import.meta.url })
  expect(() => alias.commands(M, {}, { queries: [Status], onDefect })).toThrow("own queries")
  expect(() => Panel.commands(M, { Save: save }, { onDefect })).toThrow("Undeclared query")
  expect(() => Panel.commands(M, { Status: save }, { queries: [Status], onDefect })).toThrow(
    "Duplicate panel service",
  )
  expect(() => Panel.commands(M, {}, { queries: [Status, Status], onDefect })).toThrow(
    "Duplicate panel service",
  )
  expect(() => Panel.query("Invalid", Worker.Get, { poll: { initial: 2000, max: 1000 } })).toThrow(
    "polling interval",
  )
})

test("an interrupted mutation sends no message and never enters a failure mapper", async () => {
  let calls = 0
  const interrupt = () => {
    calls++
    return Effect.interrupt
  }
  const exit = await Effect.runPromise(
    Effect.exit(Commands.Save.make({ amount: 2 }).effect).pipe(
      Effect.provide(panel.layer),
      Effect.provideService(Bindings, {
        host: "popup",
        mode: "live",
        allowed: new Set(["Worker/Counter/Get", "Worker/Counter/Set"]),
        overrides: new Map<object, typeof interrupt>([
          [Worker.Get, interrupt],
          [Worker.Set, interrupt],
        ]),
      }),
    ),
  )
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
  expect(calls).toBe(1)
})
