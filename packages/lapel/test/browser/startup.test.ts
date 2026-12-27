import { afterEach, expect, test, vi } from "bun:test"
import { Effect } from "effect"
import { start, startContent } from "../../src/browser/startup.ts"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test("listeners receive the first event and scoped work outlives synchronous setup", () => {
  const events = new EventTarget()
  let received = 0
  let stopped = false
  const onEvent = () => received++
  const close = start(
    Effect.gen(function* () {
      events.addEventListener("first", onEvent)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => events.removeEventListener("first", onEvent)),
      )
      const ongoing = Effect.callback(() =>
        Effect.sync(() => {
          stopped = true
        }),
      )
      yield* Effect.forkScoped(ongoing, { startImmediately: true })
    }),
  )
  events.dispatchEvent(new Event("first"))
  expect(received).toBe(1)
  expect(stopped).toBe(false)
  close()
  events.dispatchEvent(new Event("first"))
  expect(received).toBe(1)
  expect(stopped).toBe(true)
})

test("failed setup releases resources and surfaces the original defect", () => {
  const error = new Error("setup failed")
  let released = false
  const setup = Effect.gen(function* () {
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        released = true
      }),
    )
    return yield* Effect.die(error)
  })
  expect(() => startContent(setup)).toThrow(error)
  expect(released).toBe(true)
})

test("a suspended setup is interrupted and cannot resume after rejection", async () => {
  const gate = Promise.withResolvers<void>()
  const events: string[] = []
  const setup = Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.sync(() => events.push("released")))
    yield* Effect.promise(() => gate.promise)
    events.push("late registration")
  })
  expect(() => start(setup)).toThrow("Setup must be synchronous")
  gate.resolve()
  await Bun.sleep(0)
  expect(events).toEqual(["released"])
})

function page() {
  vi.useFakeTimers()
  const target = Object.assign(new EventTarget(), { setInterval, clearInterval })
  const runtime = { id: "extension" }
  vi.stubGlobal("window", target)
  vi.stubGlobal("chrome", { runtime })
  const events: string[] = []
  startContent(
    Effect.gen(function* () {
      events.push("started")
      yield* Effect.addFinalizer(() => Effect.sync(() => events.push("released")))
    }),
  )
  return { target, runtime, events }
}

test("back-forward cache restores the same scope until the document actually leaves", () => {
  const { target, events } = page()
  target.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }))
  target.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
  vi.advanceTimersByTime(2000)
  expect(events).toEqual(["started"])
  target.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }))
  expect(events).toEqual(["started", "released"])
  expect(vi.getTimerCount()).toBe(0)
})

test("extension reload releases a live content script even without navigation", () => {
  const { runtime, events } = page()
  Reflect.deleteProperty(runtime, "id")
  vi.advanceTimersByTime(2000)
  expect(events).toEqual(["started", "released"])
  expect(vi.getTimerCount()).toBe(0)
})

test("restoring a document with an invalidated runtime releases it before the next tick", () => {
  const { target, runtime, events } = page()
  target.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }))
  Object.defineProperty(runtime, "id", {
    get() {
      throw new Error("Extension context invalidated")
    },
  })
  target.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
  expect(events).toEqual(["started", "released"])
  expect(vi.getTimerCount()).toBe(0)
})
