import { Deferred, Effect, Fiber, type Scope } from "effect"
import * as Binding from "../binding.ts"

export interface ContentUISession {
  readonly root: ShadowRoot
  /** Pass to addEventListener to remove the listener when this session ends. */
  readonly signal: AbortSignal
  /** Safe to use as an event listener. Only dismisses this instance. */
  readonly dismiss: () => void
}

type Setup = (session: ContentUISession) => Effect.Effect<void, never, Scope.Scope>

// Separate content bundles in the same isolated world must agree on the owner.
const sessions = Symbol.for("lapel:content-ui")
type Page = Document & { [sessions]?: Map<string, Fiber.Fiber<unknown, unknown>> }

function runSession(id: string, setup: Setup, ready: Deferred.Deferred<void>) {
  return Effect.gen(function* () {
    const page: Page = document
    page[sessions] ??= new Map()
    const current = page[sessions]
    const self = yield* Effect.fiber
    const dismiss = () => self.interruptUnsafe()
    const controller = new AbortController()
    const { signal } = controller
    const host = page.createElement("div")
    const root = host.attachShadow({ mode: "closed" })

    // Claim the slot before waiting so concurrent replacements form a queue.
    const previous = current.get(id)
    current.set(id, self)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (current.get(id) === self) current.delete(id)
      }),
    )
    window.addEventListener("pagehide", dismiss, { capture: true, signal })
    if (previous) yield* Fiber.interrupt(previous)

    yield* Effect.gen(function* () {
      page.documentElement.append(host)
      yield* setup({ root, signal, dismiss })
      yield* Deferred.succeed(ready, undefined)
      yield* Effect.never
    }).pipe(
      Effect.interruptible,
      Effect.ensuring(
        Effect.sync(() => {
          controller.abort()
          host.remove()
        }),
      ),
    )
  }).pipe(
    Effect.scoped,
    Effect.onExit((exit) => Deferred.done(ready, exit)),
  )
}

/**
 * Mount one UI per document and id. The request waits for setup, then the page owns
 * its scope until dismissal, replacement or pagehide. Use forkScoped for timers
 * and addFinalizer for other resources that must outlive the request.
 */
export const ContentUI = (id: string) =>
  Binding.define(`ContentUI/${id}`, {
    hosts: ["content"],
    run: (setup: Setup) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>()
          const session = yield* Effect.forkDetach(runSession(id, setup, ready), {
            startImmediately: true,
            uninterruptible: true,
          })
          yield* restore(Deferred.await(ready)).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(session)),
          )
        }),
      ),
  })
