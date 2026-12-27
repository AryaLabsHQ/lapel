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

test("registration stays on the first turn across scheduler yields", () => {
  let count = 0
  const close = start(
    Effect.forEach(Array.from({ length: 5000 }), () => Effect.sync(() => count++), {
      discard: true,
    }),
  )
  expect(count).toBe(5000)
  close()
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
  // A real browser alone can issue trusted lifecycle events. Exercise both
  // the trusted callback and the untrusted page event with the same listener.
  type Transition = Pick<PageTransitionEvent, "isTrusted" | "persisted">
  const listeners = new Map<string, (event: Transition) => void>()
  const target = {
    setInterval,
    clearInterval,
    addEventListener(
      name: string,
      listener: (event: Transition) => void,
      { signal }: { signal: AbortSignal },
    ) {
      listeners.set(name, listener)
      signal.addEventListener("abort", () => listeners.delete(name))
    },
    dispatch(name: string, persisted: boolean, isTrusted = true) {
      listeners.get(name)?.({ persisted, isTrusted })
    },
  }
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
  target.dispatch("pagehide", false, false)
  target.dispatch("pagehide", true)
  target.dispatch("pageshow", true)
  vi.advanceTimersByTime(2000)
  expect(events).toEqual(["started"])
  target.dispatch("pagehide", false)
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
  target.dispatch("pagehide", true)
  Object.defineProperty(runtime, "id", {
    get() {
      throw new Error("Extension context invalidated")
    },
  })
  target.dispatch("pageshow", true)
  expect(events).toEqual(["started", "released"])
  expect(vi.getTimerCount()).toBe(0)
})
