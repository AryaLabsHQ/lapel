import { afterEach, expect, mock, spyOn, test, vi } from "bun:test"
import * as Test from "@lapeljs/core/browser/testing"
import * as Chrome from "@lapeljs/core/chrome"
import * as Activation from "@lapeljs/core/chrome/activation"
import { Effect, Scope } from "effect"
import { handoffKey, requestScript } from "../../src/browser/activation.ts"
import note, { Note } from "./activation/note.ts"
import { prerender } from "./prerender.ts"
import { automatic } from "./resources.ts"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** Run an activation and a full script that logs what it received, on a page that is showing. */
function host<A>(run: Parameters<typeof Activation.make<A>>[0], full = () => {}) {
  const fixture = prerender()
  fixture.page.prerendering = false
  const first = Activation.make(run)
  const log: unknown[] = []
  const entry = Note.implement({
    uses: { value: Chrome.activated(first), context: Chrome.context },
    run: ({ value, context }) =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => log.push("full closed")))
        log.push(value, context.active())
        full()
      }),
  })
  const scope = Scope.makeUnsafe()
  const open = () => Effect.runSync(Scope.provide(Test.scriptHost(Note, entry, first).setup, scope))
  return {
    ...fixture,
    log,
    open,
    released: () => {
      expect(fixture.events.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    },
  }
}

/** Keep the context an activation receives, as a listener would. */
function deferred() {
  let context: Activation.ActivationContext<string> | undefined
  const closed = mock(() => {})
  const page = host<string>((received) =>
    Effect.gen(function* () {
      context = received
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          page.log.push("activation closed")
          closed()
        }),
      )
    }),
  )
  page.open()
  if (!context) throw new Error("The activation did not run")
  return { ...page, context, closed }
}

test("an ordinary page runs only the activation, and the first start runs the full script once", () => {
  const { context, log, leave, released, closed } = deferred()
  expect(log).toEqual([])
  context.start("first")
  expect(log).toEqual(["first", true])
  context.start("second")
  expect(log).toEqual(["first", true])
  expect(context.active()).toBe(true)
  leave()
  expect(log).toEqual(["first", true, "full closed", "activation closed"])
  expect(closed).toHaveBeenCalledTimes(1)
  expect(context.active()).toBe(false)
  released()
})

test("a start during setup waits until the activation's own listeners are in place", () => {
  const page = host<string>(({ start }) =>
    Effect.sync(() => {
      start("early")
      start("again")
      page.log.push("listening")
    }),
  )
  page.open()
  expect(page.log).toEqual(["listening", "early", true])
  page.leave()
  page.released()
})

test("closing during setup leaves no timer or listener and prevents every later start", () => {
  for (const order of ["close first", "start first"]) {
    let context: Activation.ActivationContext<string> | undefined
    const finalized = mock(() => {})
    const page = host<string>((received) =>
      Effect.gen(function* () {
        context = received
        if (order === "start first") received.start("too soon")
        received.close()
        received.close()
        expect(received.active()).toBe(false)
        received.start("too late")
        // A listener registered after the decision is released at once.
        yield* Effect.addFinalizer(() => Effect.sync(finalized))
      }),
    )
    page.open()
    expect(finalized).toHaveBeenCalledTimes(1)
    page.released()
    context?.start("later")
    context?.close()
    expect(page.log).toEqual([])
    expect(finalized).toHaveBeenCalledTimes(1)
  }
})

test("closing later releases the page listeners, and closes a running full script first", () => {
  const waiting = deferred()
  waiting.context.close()
  waiting.context.close()
  waiting.context.start("late")
  expect(waiting.log).toEqual(["activation closed"])
  expect(waiting.context.active()).toBe(false)
  waiting.released()

  const running = deferred()
  running.context.start("on")
  running.context.close()
  running.context.close()
  expect(running.log).toEqual(["on", true, "full closed", "activation closed"])
  running.released()
})

test("losing the runtime ends the activation without starting the full script", () => {
  const { context, runtime, log, released } = deferred()
  runtime.id = ""
  context.start("stale")
  expect(log).toEqual(["activation closed"])
  released()
})

test("a prerendered page runs neither entry until it is shown", () => {
  const run = mock(({ start }: Activation.ActivationContext<string>) =>
    Effect.sync(() => start("shown")),
  )
  const page = host(run)
  page.page.prerendering = true
  page.open()
  page.activate(false)
  page.activate()
  expect(run).not.toHaveBeenCalled()
  page.page.prerendering = false
  page.activate()
  page.activate()
  expect(run).toHaveBeenCalledTimes(1)
  expect(page.log).toEqual(["shown", true])
  page.leave()
  page.released()

  const rejected = host<string>(({ close }) => Effect.sync(close))
  rejected.page.prerendering = true
  rejected.open()
  rejected.page.prerendering = false
  rejected.activate()
  rejected.released()
  expect(rejected.log).toEqual([])
})

test("a full script that fails to start closes the activation and reports the failure", () => {
  const page = host<string>(
    ({ start }) => Effect.sync(() => start("bad")),
    () => {
      throw new Error("Broken interface")
    },
  )
  expect(page.open).toThrow("Broken interface")
  page.released()
})

test("the test host asks for exactly the activation a script declares", async () => {
  const other = Activation.make<string>(() => Effect.void)
  const Plain = Chrome.ContentScript("Plain", automatic)
  const plain = Plain.implement({ uses: {}, run: () => Effect.void })
  const reader = Plain.implement({
    uses: { value: Chrome.activated(other) },
    run: () => Effect.void,
  })
  const error = (host: ReturnType<typeof Test.scriptHost>) =>
    Effect.runPromise(Effect.flip(Effect.scoped(host.setup)))
  expect(await error(Test.scriptHost(Note, note))).toMatchObject({
    message: "Pass the activation that Note declares",
  })
  expect(await error(Test.scriptHost(Plain, plain, other))).toMatchObject({
    message: "Plain declares no activation",
  })
  for (const mismatched of [Test.scriptHost(Note, note, other), Test.scriptHost(Plain, reader)]) {
    expect(await error(mismatched)).toMatchObject({ details: { code: "LAPEL_ACTIVATION" } })
  }
})

/** Ask a worker for the full script and choose its answer. */
function request() {
  const answer = Promise.withResolvers<unknown>()
  const sendMessage = mock((_message: object) => answer.promise)
  vi.stubGlobal("chrome", { runtime: { sendMessage } })
  const finalizers: (() => void)[] = []
  const handoff = {
    value: "queued",
    active: () => true,
    close: mock(() => {
      for (const run of finalizers.splice(0)) run()
    }),
    onClose: (run: () => void) => void finalizers.push(run),
  }
  const key = Symbol.for(handoffKey("Note"))
  requestScript("Note")(handoff)
  expect(sendMessage.mock.calls).toEqual([[{ _tag: "lapel/Activate", script: "Note" }]])
  expect(Reflect.get(globalThis, key)).toBe(handoff)
  return { answer, handoff, sendMessage, offered: () => Reflect.has(globalThis, key), key }
}

test("a refused or lost injection withdraws the offer and closes without a second request", async () => {
  const report = spyOn(console, "error").mockImplementation(() => {})
  try {
    for (const settle of ["refused", "lost"]) {
      const { answer, handoff, sendMessage, offered } = request()
      if (settle === "refused") answer.resolve(false)
      else answer.reject(new Error("Receiving end does not exist"))
      await answer.promise.catch(() => {})
      await Promise.resolve()
      expect(offered()).toBe(false)
      expect(handoff.close).toHaveBeenCalledTimes(1)
      expect(sendMessage).toHaveBeenCalledTimes(1)
    }
    expect(report.mock.calls).toEqual(Array(2).fill(["Could not load the full script for Note"]))
  } finally {
    report.mockRestore()
  }
})

test("a reply lost after the full script took the offer leaves it running", async () => {
  const { answer, handoff, key } = request()
  Reflect.deleteProperty(globalThis, key)
  answer.reject(new Error("The message port closed"))
  await answer.promise.catch(() => {})
  await Promise.resolve()
  expect(handoff.close).not.toHaveBeenCalled()
})

test("a page that leaves before the full script arrives withdraws the offer", () => {
  const { handoff, offered } = request()
  handoff.close()
  expect(offered()).toBe(false)
})
