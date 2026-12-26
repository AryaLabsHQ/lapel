import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { Bindings } from "../../src/binding.ts"
import { type ContentUISession, mountBinding } from "../../src/chrome/ui.ts"
import { cancellation, sessions } from "./session.ts"

export const show = (id: string) =>
  Effect.runSync(
    mountBinding(id).pipe(
      Effect.provideService(Bindings, {
        mode: "live",
        host: "content",
        allowed: new Set([`ContentUI/${id}`]),
      }),
    ),
  )

async function reentry(reinjected: typeof show) {
  const mount = show("Self")
  const otherBundle = reinjected("Self")
  const errors: string[] = []
  const attempt = otherBundle(() => Effect.void).pipe(
    Effect.matchCause({
      onFailure: (cause) => {
        errors.push(String(Cause.squash(cause)))
      },
      onSuccess: () => {
        errors.push("unexpected replacement")
      },
    }),
  )
  const attempted = Effect.runSync(Deferred.make<void>())
  const closed = Effect.runSync(Deferred.make<void>())
  await Effect.runPromise(
    mount(() =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          attempt.pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
        )
        yield* Effect.forkScoped(
          Effect.sleep(10).pipe(
            Effect.andThen(attempt),
            Effect.andThen(Deferred.succeed(attempted, undefined)),
          ),
        )
      }),
    ),
  )
  await Effect.runPromise(Deferred.await(attempted))
  window.dispatchEvent(new PageTransitionEvent("pagehide"))
  await Effect.runPromise(Deferred.await(closed))
  await Effect.runPromise(mount(() => attempt))
  await Effect.runPromise(otherBundle(() => Effect.void))
  const hosts = document.querySelectorAll("html > div").length
  window.dispatchEvent(new PageTransitionEvent("pagehide"))
  await Effect.runPromise(mount(() => show("Nested")(() => attempt)))
  window.dispatchEvent(new PageTransitionEvent("pagehide"))
  return { errors, hosts }
}

async function replaceNotice(reinjected: typeof show) {
  const picker = show("Picker")
  const notice = reinjected("Notice")
  const events: string[] = []
  const done = Effect.runSync(Deferred.make<void>())
  await Effect.runPromise(
    show("Notice")(({ root, signal }) =>
      Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* Effect.yieldNow
          if (signal.aborted && !root.host.isConnected) events.push("old notice released")
          // This would wait for the picker which is itself waiting for this finalizer.
          const exit = yield* Effect.exit(picker(() => Effect.void))
          if (Exit.isFailure(exit)) events.push("cycle rejected")
        }),
      ),
    ),
  )
  await Effect.runPromise(
    picker(({ dismiss }) =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Deferred.succeed(done, undefined))
        yield* Effect.forkScoped(
          Effect.yieldNow.pipe(
            Effect.andThen(
              notice(({ root }) =>
                Effect.sync(() => {
                  root.textContent = "Copied"
                  events.push("new notice mounted")
                }),
              ),
            ),
            Effect.ensuring(Effect.sync(dismiss)),
          ),
        )
      }),
    ),
  )
  await Effect.runPromise(Deferred.await(done))
  const hosts = document.querySelectorAll("html > div").length
  window.dispatchEvent(new PageTransitionEvent("pagehide"))
  return { events, hosts }
}

export async function exercise(reinjected: typeof show) {
  const finalized: string[] = []
  const events: string[] = []
  const cancelledTimers: string[] = []
  const panel = (name: string, event: "click" | "keydown" = "click") => {
    const finished = Effect.runSync(Deferred.make<void>())
    const setup = ({ root, signal, dismiss }: ContentUISession) =>
      Effect.gen(function* () {
        root.textContent = name
        document.addEventListener(
          event,
          () => {
            events.push(name)
            dismiss()
          },
          { signal },
        )
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Effect.yieldNow
            finalized.push(name)
            yield* Deferred.succeed(finished, undefined)
          }),
        )
        yield* Effect.forkScoped(
          Effect.sleep("1 minute").pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                cancelledTimers.push(name)
              }),
            ),
          ),
          { startImmediately: true },
        )
      })
    return { setup, closed: Deferred.await(finished).pipe(Effect.timeout("2 seconds")) }
  }

  const mount = show("Panel")
  const first = panel("first")
  const second = panel("second")
  const other = panel("other", "keydown")
  let staleDismiss: () => void = () => {}
  await Effect.runPromise(
    mount((session) => {
      staleDismiss = session.dismiss
      return first.setup(session)
    }),
  )
  const host = document.querySelector("html > div")
  const isolated = host?.shadowRoot === null && host.textContent === ""
  await Effect.runPromise(reinjected("Panel")(second.setup))
  await Effect.runPromise(show("Other")(other.setup))
  const concurrent = document.querySelectorAll("html > div").length
  const replaced = [...finalized]
  staleDismiss()
  document.dispatchEvent(new MouseEvent("click"))
  document.dispatchEvent(new MouseEvent("click"))
  await Effect.runPromise(second.closed)
  const afterDismiss = [...finalized]

  window.dispatchEvent(new PageTransitionEvent("pagehide"))
  await Effect.runPromise(other.closed)
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
  const afterPagehide = [...finalized]

  const interrupted = await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal>()
      const request = yield* Effect.forkChild(
        mount(({ signal }) => Deferred.succeed(started, signal).pipe(Effect.andThen(Effect.never))),
      )
      const signal = yield* Deferred.await(started)
      yield* Fiber.interrupt(request)
      return signal.aborted
    }),
  )
  const failure = await Effect.runPromiseExit(mount(() => Effect.die("render failed")))

  // Navigation during asynchronous teardown must also cancel the waiting mount.
  const queued = await Effect.runPromise(
    Effect.gen(function* () {
      const closing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* mount(() =>
        Effect.addFinalizer(() =>
          Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
      )
      let opened = false
      const replacement = yield* Effect.forkChild(
        mount(() =>
          Effect.sync(() => {
            opened = true
          }),
        ),
      )
      yield* Deferred.await(closing)
      window.dispatchEvent(new PageTransitionEvent("pagehide"))
      yield* Deferred.succeed(release, undefined)
      const exit = yield* Fiber.await(replacement)
      return { opened, cancelled: Exit.isFailure(exit) }
    }).pipe(Effect.timeout("2 seconds")),
  )
  return {
    sessions: await Effect.runPromise(sessions),
    cancellation: await Effect.runPromise(cancellation),
    notice: await replaceNotice(reinjected),
    reentry: await reentry(reinjected),
    isolated,
    replaced,
    afterDismiss,
    afterPagehide,
    concurrent,
    events,
    cancelledTimers,
    interrupted,
    queued,
    failed: Exit.isFailure(failure),
    remaining: document.querySelectorAll("html > div").length,
  }
}
