import { Context, Deferred, Effect, Fiber, type Scope } from "effect"
import * as Binding from "../binding.ts"

export interface ContentUISession {
  readonly root: ShadowRoot
  /** Pass to addEventListener to remove the listener when this session ends. */
  readonly signal: AbortSignal
  /** Safe to use as an event listener. Only dismisses this instance. */
  readonly dismiss: () => void
}

type Setup = (session: ContentUISession) => Effect.Effect<void, never, Scope.Scope>

interface Session {
  readonly id: string
  readonly waiting: Set<Session>
}
// Separate content bundles in the same isolated world must agree on the owner.
const sessions = Symbol.for("lapel:content-ui")
const CurrentSession = Context.Reference<Session | undefined>("lapel/ContentUI/Session", {
  defaultValue: () => undefined,
})
type Page = Document & {
  [sessions]?: Map<string, { session: Session; fiber: Fiber.Fiber<unknown, unknown> }>
}

// Follow pending mounts and teardowns by instance. An already acknowledged
// mount is independent of its caller, even if both UIs are still on the page.
function waitsFor(previous: Session, caller: Session) {
  const pending = new Set([previous])
  for (const session of pending) {
    if (session === caller) return true
    for (const dependency of session.waiting) pending.add(dependency)
  }
  return false
}

function runSession(
  session: Session,
  setup: Setup,
  ready: Deferred.Deferred<void>,
  caller: Session | undefined,
) {
  const { id } = session
  return Effect.gen(function* () {
    const page: Page = document
    page[sessions] ??= new Map()
    const current = page[sessions]
    const self = yield* Effect.fiber
    const previous = current.get(id)
    if (caller && previous && waitsFor(previous.session, caller)) {
      return yield* Effect.die(
        new Error(`ContentUI/${caller.id} cannot replace ContentUI/${id} in a cycle`),
      )
    }
    const dismiss = () => self.interruptUnsafe()
    const controller = new AbortController()
    const { signal } = controller
    const host = page.createElement("div")
    const root = host.attachShadow({ mode: "closed" })

    // Claim before waiting and release only after all user finalizers.
    if (previous) session.waiting.add(previous.session)
    current.set(id, { session, fiber: self })
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (current.get(id)?.session === session) current.delete(id)
      }),
    )
    window.addEventListener("pagehide", dismiss, { capture: true, signal })
    if (previous) {
      yield* Fiber.interrupt(previous.fiber)
      session.waiting.delete(previous.session)
    }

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
    Effect.provideService(CurrentSession, session),
    Effect.onExit((exit) => Deferred.done(ready, exit)),
  )
}

/**
 * Mount one UI per document and id. The request waits for setup, then the page owns
 * its scope until dismissal, replacement or pagehide. Use forkScoped for timers
 * and addFinalizer for other resources that must outlive the request.
 *
 * UI sessions may replace independent UIs. A mount that would wait on its own
 * setup, scoped work or cleanup (even indirectly) is a defect. Use dismiss to
 * close the current instance and replace it from outside that session.
 */
export const ContentUI = (id: string) =>
  Binding.define(`ContentUI/${id}`, {
    hosts: ["content"],
    run: (setup: Setup) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const caller = yield* CurrentSession
          const ready = yield* Deferred.make<void>()
          const session: Session = { id, waiting: new Set() }
          caller?.waiting.add(session)
          const fiber = yield* Effect.forkDetach(runSession(session, setup, ready, caller), {
            startImmediately: true,
            uninterruptible: true,
          })
          yield* restore(Deferred.await(ready)).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(fiber)),
            Effect.ensuring(Effect.sync(() => caller?.waiting.delete(session))),
          )
        }),
      ),
  })
