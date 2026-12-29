import { Effect, type Scope } from "effect"
import { startup } from "./prepare.ts"

/** Use what the startup script read for this binding, unless its keys have changed since. */
export const reuseRead = <E>(
  id: string,
  read: Effect.Effect<Record<string, unknown>, E>,
): Effect.Effect<Record<string, unknown>, E> =>
  globalThis.__LAPEL_PREPARED__ === false
    ? read
    : Effect.suspend(() => {
        const early = startup()?.takeRead(id)
        if (!early) return read
        return Effect.flatMap(
          Effect.promise(() => early),
          (items) => (items ? Effect.succeed(items) : read),
        )
      })

/** Call before writing these keys, or before a read that has to be made now. */
export const dropReads = (area: string, keys: readonly string[]) => startup()?.drop(area, keys)

/** Hold the lock that the startup script asked for until the scope closes. Null if there's none. */
export const reuseLock = (id: string): Effect.Effect<string | null, never, Scope.Scope> =>
  globalThis.__LAPEL_PREPARED__ === false
    ? Effect.succeed(null)
    : Effect.gen(function* () {
        const early = startup()?.takeLock(id)
        if (!early) return null
        yield* Effect.addFinalizer(() => Effect.sync(early.release))
        return yield* Effect.promise(() =>
          early.granted.then(
            () => early.name,
            () => null,
          ),
        )
      })
