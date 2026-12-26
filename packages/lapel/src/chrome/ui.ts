import { Cause, Context, Deferred, Effect, Exit, Fiber, Schema, type Scope } from "effect"
import * as Binding from "../binding.ts"

export interface ContentUISession {
  readonly root: ShadowRoot
  /** Pass to addEventListener to remove the listener when this session ends. */
  readonly signal: AbortSignal
  /** Acknowledge startup once the UI can accept input. Safe to call from a DOM callback. */
  readonly ready: () => void
  /** Safe to use as an event listener. Only dismisses this instance. */
  readonly dismiss: () => void
}

type Run<E> = (session: ContentUISession) => Effect.Effect<void, E, Scope.Scope>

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

function runSession<E>(
  session: Session,
  run: Run<E>,
  started: Deferred.Deferred<void, E>,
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
    const controller = new AbortController()
    const { signal } = controller
    const dismiss = () => {
      self.interruptUnsafe()
      controller.abort()
    }
    const ready = () => {
      if (!signal.aborted && current.get(id)?.session === session) {
        Deferred.doneUnsafe(started, Effect.void)
      }
    }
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
      yield* run({ root, signal, dismiss, ready })
      if (!Deferred.isDoneUnsafe(started)) {
        return yield* Effect.die(new Error(`ContentUI/${id} completed before ready()`))
      }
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
    Effect.onExit((exit) => {
      if (!Deferred.isDoneUnsafe(started)) return Deferred.done(started, exit)
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
        // The caller has already returned. Do not expose page data in diagnostics.
        return Effect.logError(`ContentUI/${id} failed after ready()`)
      }
      return Effect.void
    }),
  )
}

function start<E>(id: string, run: Run<E>) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const caller = yield* CurrentSession
      const started = yield* Deferred.make<void, E>()
      const session: Session = { id, waiting: new Set() }
      caller?.waiting.add(session)
      const fiber = yield* Effect.forkDetach(runSession(session, run, started, caller), {
        startImmediately: true,
        uninterruptible: true,
      })
      yield* restore(Deferred.await(started)).pipe(
        Effect.onInterrupt(() =>
          Deferred.isDoneUnsafe(started) ? Effect.void : Fiber.interrupt(fiber),
        ),
        Effect.ensuring(Effect.sync(() => caller?.waiting.delete(session))),
      )
    }),
  )
}

function mountBinding(id: string) {
  return Binding.define(`ContentUI/${id}`, {
    hosts: ["content"],
    run: (setup: Run<never>) =>
      start(id, (session) =>
        Effect.gen(function* () {
          yield* setup(session)
          session.ready()
          yield* Effect.never
        }),
      ),
  })
}

interface Definition<U extends Binding.Uses<"content">, P, E> {
  readonly payload?: Schema.Schema<P>
  readonly uses: U
  readonly run: (
    uses: Binding.Resolved<U, "content">,
    session: ContentUISession,
    payload: NoInfer<P>,
  ) => Effect.Effect<void, E, Scope.Scope>
}

/** Mount with a setup callback. Setup completion acknowledges the mount. */
export function ContentUI(id: string): ReturnType<typeof mountBinding>
/**
 * Start one session per document and id. Startup waits for ready() or a failure.
 * After ready(), the document owns the run effect until it ends, is dismissed,
 * is replaced or the page hides. Completing before ready() is a defect.
 * Replacing a UI that would wait on this session's own work is also a defect.
 */
export function ContentUI<const U extends Binding.Uses<"content">, P = void, E = never>(
  id: string,
  definition: Definition<U, P, E>,
): { readonly start: Binding.Handle<"content", (payload: P) => Effect.Effect<void, E>> }
export function ContentUI<const U extends Binding.Uses<"content">, P, E>(
  id: string,
  definition?: Definition<U, P, E>,
) {
  if (!definition) return mountBinding(id)
  const check = definition.payload
    ? Schema.decodeUnknownEffect(Schema.toType(definition.payload), { onExcessProperty: "error" })
    : (value: P) =>
        value === undefined
          ? Effect.succeed(value)
          : Effect.die(new Error(`ContentUI/${id} takes no payload`))
  return {
    start: Binding.compose(
      `ContentUI/${id}`,
      ["content"],
      definition.uses,
      (uses) => (payload: P) =>
        check(payload).pipe(
          Effect.orDie,
          Effect.andThen((checked) =>
            start(id, (session) => definition.run(uses, session, checked)),
          ),
        ),
    ),
  }
}
