import { Cause, Deferred, Effect, Exit, Fiber, Logger, Schema } from "effect"
import { Bindings, make, resolve } from "../../src/binding.ts"
import { ContentUI, type ContentUISession } from "../../src/chrome/ui.ts"

const hosts = () => document.querySelectorAll("html > div").length

/** Exercise the public .start handle with a request whose lifetime ends before the UI's. */
export const sessions = Effect.gen(function* () {
  const entered = yield* Deferred.make<ContentUISession>()
  const finish = yield* Deferred.make<void>()
  const closed = yield* Deferred.make<void>()
  const picker = ContentUI("Pick", {
    uses: {},
    payload: Schema.Struct({ label: Schema.String }),
    run: (_, session, { label }) =>
      Effect.gen(function* () {
        session.root.textContent = label
        yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined))
        yield* Deferred.succeed(entered, session)
        yield* Deferred.await(finish)
      }),
  })
  const { start } = yield* resolve({ start: picker.start }, "content")
  const request = yield* Effect.forkChild(start({ label: "pick" }))
  const session = yield* Deferred.await(entered)
  const pending = request.pollUnsafe() === undefined
  session.ready()
  session.ready()
  yield* Fiber.join(request)
  const mounted = hosts() === 1 && session.root.textContent === "pick"

  // An invalid request cannot tear down an existing session.
  // @ts-expect-error Payload fields must match the schema, including for local calls.
  const malformed = yield* Effect.exit(start({ label: 42 }))
  const preserved = Exit.isFailure(malformed) && !session.signal.aborted && hosts() === 1
  yield* Deferred.succeed(finish, undefined)
  yield* Deferred.await(closed)
  const completed = session.signal.aborted && !session.root.host.isConnected

  const preflight = ContentUI("Preflight", {
    uses: {},
    run: () => Effect.fail("unavailable" as const),
  })
  const noReady = ContentUI("Forgot", { uses: {}, run: () => Effect.void })
  const { fail, forgot } = yield* resolve(
    { fail: preflight.start, forgot: noReady.start },
    "content",
  )
  const failed: "unavailable" = yield* Effect.flip(fail())
  const missing = yield* Effect.exit(forgot())
  const defect = Exit.isFailure(missing) && String(Cause.squash(missing.cause))

  let attempts = 0
  const publish = make("Publish", {
    uses: {},
    run: () => {
      attempts++
      return Effect.fail("sensitive page text")
    },
  })
  const notice = ContentUI("Notice", {
    uses: { publish },
    run: ({ publish }, session) =>
      Effect.gen(function* () {
        session.ready()
        yield* Effect.yieldNow
        return yield* publish()
      }),
  })
  const { notify } = yield* resolve({ notify: notice.start }, "content")
  const logged = yield* Deferred.make<string>()
  const logger = Logger.make(({ message }) =>
    Deferred.doneUnsafe(logged, Effect.succeed(String(message))),
  )
  yield* notify().pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
  const diagnostic = yield* Deferred.await(logged)
  return {
    pending,
    mounted,
    preserved,
    completed,
    failed,
    defect,
    attempts,
    diagnostic,
    remaining: hosts(),
  }
}).pipe(
  Effect.provideService(Bindings, {
    mode: "live",
    host: "content",
    allowed: new Set([
      "ContentUI/Pick",
      "ContentUI/Preflight",
      "ContentUI/Forgot",
      "ContentUI/Notice",
      "Binding/Publish",
    ]),
  }),
)

export const cancellation = Effect.gen(function* () {
  const first = yield* Deferred.make<ContentUISession>()
  const second = yield* Deferred.make<ContentUISession>()
  const picker = ContentUI("Pick", {
    uses: {},
    run: (_, session) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(Deferred.isDoneUnsafe(first) ? second : first, session)
        return yield* Effect.never
      }),
  })
  const { start } = yield* resolve({ start: picker.start }, "content")
  const old = yield* Effect.forkChild(start())
  const previous = yield* Deferred.await(first)
  const replacement = yield* Effect.forkChild(start())
  const current = yield* Deferred.await(second)
  previous.ready()
  previous.dismiss()
  const exit = yield* Fiber.await(old)
  const replaced = Exit.isFailure(exit) && previous.signal.aborted
  const waiting = !current.signal.aborted && replacement.pollUnsafe() === undefined
  yield* Fiber.interrupt(replacement)
  return { replaced, waiting, aborted: current.signal.aborted && hosts() === 0 }
}).pipe(
  Effect.provideService(Bindings, {
    mode: "live",
    host: "content",
    allowed: new Set(["ContentUI/Pick"]),
  }),
)
