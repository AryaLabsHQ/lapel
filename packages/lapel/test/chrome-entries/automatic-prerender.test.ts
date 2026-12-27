import { afterEach, expect, mock, test, vi } from "bun:test"
import * as Test from "@lapeljs/core/browser/testing"
import { Effect, Exit, Scope } from "effect"
import { startContent } from "../../src/browser/startup.ts"
import { Capture, Reader } from "./automatic-reader.ts"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

type Transition = { isTrusted: boolean; persisted?: boolean }

function prerender() {
  vi.useFakeTimers()
  const events = new Map<string, (event: Transition) => void>()
  const target = {
    addEventListener(
      name: string,
      listener: (event: Transition) => void,
      { signal }: { signal: AbortSignal },
    ) {
      events.set(name, listener)
      signal.addEventListener("abort", () => events.delete(name))
    },
    removeEventListener(name: string) {
      events.delete(name)
    },
  }
  const page = { ...target, prerendering: true }
  const runtime = {
    id: "test-extension",
    sendMessage: mock(async () => ({ _tag: "Success", value: null })),
    onMessage: { addListener: mock(() => {}), removeListener: mock(() => {}) },
  }
  vi.stubGlobal("document", page)
  vi.stubGlobal("window", { ...target, setInterval, clearInterval })
  vi.stubGlobal("chrome", { runtime })
  const activate = (isTrusted = true) => events.get("prerenderingchange")?.({ isTrusted })
  const leave = () => events.get("pagehide")?.({ isTrusted: true, persisted: false })
  return { page, runtime, activate, leave, events }
}

test("automatic startup and its first worker call wait for actual activation", () => {
  const { page, runtime, activate, leave, events } = prerender()
  const entry = Reader.implement({
    uses: { pause: Capture.Pause },
    run: ({ pause }) =>
      Effect.gen(function* () {
        yield* Effect.forkScoped(pause(), { startImmediately: true })
        return {
          Current: () => Effect.succeed(true),
          SetReading: ({ read }) => Effect.succeed(read),
          Pause: () => Effect.void,
        }
      }),
  })
  const scope = Scope.makeUnsafe()
  try {
    Effect.runSync(Scope.provide(Test.scriptHost(Reader, entry).setup, scope))
    activate(false)
    activate()
    page.prerendering = false
    activate(false)
    expect(runtime.sendMessage).not.toHaveBeenCalled()
    expect(runtime.onMessage.addListener).not.toHaveBeenCalled()
    activate()
    activate()
    expect(runtime.sendMessage).toHaveBeenCalledTimes(1)
    expect(runtime.onMessage.addListener).toHaveBeenCalledTimes(1)
    leave()
    expect(runtime.onMessage.removeListener).toHaveBeenCalledTimes(1)
    expect(events.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    Effect.runSync(Scope.close(scope, Exit.void))
  }
})

for (const reason of ["pagehide", "runtime loss", "runtime loss on activation"]) {
  test(`a pending prerender releases its listeners on ${reason}`, () => {
    const { page, runtime, activate, leave, events } = prerender()
    const setup = mock(() => {})
    startContent(Effect.sync(setup))
    if (reason === "pagehide") leave()
    else runtime.id = ""
    if (reason === "runtime loss") vi.advanceTimersByTime(1000)
    if (reason !== "runtime loss on activation") expect(events.size).toBe(0)
    page.prerendering = false
    activate()
    expect(setup).not.toHaveBeenCalled()
    expect(events.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
}

test("activation enforces synchronous setup and cleans up failures", () => {
  const { page, activate, events } = prerender()
  startContent(Effect.never)
  page.prerendering = false
  expect(() => activate()).toThrow("Setup must be synchronous")
  expect(events.size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})
