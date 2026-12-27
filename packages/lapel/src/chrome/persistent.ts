import { Duration, Effect, Exit, type Schedule, Semaphore } from "effect"

/**
 * Allocate once per worker layer. Supply an immutable settings record and the
 * resolved read and write effects. Only the application decides how to decode
 * missing or unreadable fields. No I/O runs until restore or save.
 */
export function persistent<A extends object, ReadError, WriteError>(options: {
  readonly cold: NoInfer<A>
  readonly read: Effect.Effect<A, ReadError>
  readonly write: (snapshot: Readonly<A>) => Effect.Effect<void, WriteError>
  /** Only for idempotent replacements. Use a finite schedule since saves delay shutdown. */
  readonly retryIdempotentWrite?: {
    readonly schedule: Schedule.Schedule<unknown, NoInfer<WriteError>>
    readonly while: (error: NoInfer<WriteError>) => boolean
  }
}) {
  return Effect.gen(function* () {
    let current: A = options.cold
    let committed: A | undefined
    let saveFailed = false
    const writes = yield* Semaphore.make(1)
    const staged = new Set<Partial<A>>()

    // Share each read, including its failure. Only success survives the last
    // waiter. Publish from a live waiter so an abandoned read cannot win later.
    const read = yield* Effect.cachedWithTTL(options.read, (exit) =>
      Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
    )
    const restore = Effect.map(read, (value) => {
      if (committed !== undefined) return
      current = value
      committed = value
    })

    function change(patch: Partial<A>) {
      if (committed === undefined) return
      current = { ...current, ...patch }
      // A later explicit edit wins even if it puts the same value back.
      for (const key of Reflect.ownKeys(patch)) {
        for (const pending of staged) Reflect.deleteProperty(pending, key)
      }
    }

    /** Return false immediately before restore. Stage optional fields until a write succeeds. */
    function save(patch?: Partial<A>) {
      return Effect.gen(function* () {
        if (committed === undefined) return false
        const pending = { ...patch }
        staged.add(pending)
        const attempt = Effect.gen(function* () {
          const before = current
          const snapshot = { ...before, ...pending }
          yield* options.write(snapshot)
          committed = snapshot
          current = current === before ? snapshot : { ...current, ...pending }
        })
        const policy = options.retryIdempotentWrite
        yield* (policy ? Effect.retry(attempt, policy) : attempt).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              staged.delete(pending)
              saveFailed = Exit.isFailure(exit)
            }),
          ),
          writes.withPermit,
        )
        return true
      }).pipe(Effect.uninterruptible)
    }

    return {
      current: (): Readonly<A> => current,
      restored: () => committed !== undefined,
      committed: (): Readonly<A> | undefined => committed,
      /** At least one change since the last successful snapshot, even if values match again. */
      dirty: () => committed !== undefined && current !== committed,
      saveFailed: () => saveFailed,
      change,
      restore,
      save,
    }
  })
}
