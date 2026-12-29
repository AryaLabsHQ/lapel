import { Effect, type Scope, Stream } from "effect"
import { requestLock } from "../browser/page-lock.ts"
import { reuseLock } from "../browser/prepared.ts"

/**
 * What a page keeps outside chrome.storage for its documents. localStorage writes finish before the
 * call returns, and a Web Lock ends with the page that held it.
 */
export interface Recovery {
  readonly copies: {
    readonly keys: () => readonly string[]
    readonly get: (key: string) => string | null
    /** False if the copy doesn't fit. The one it would replace stays. */
    readonly set: (key: string, copy: string) => boolean
    readonly remove: (key: string) => void
  }
  /**
   * Hold a lock of this page's own until the scope closes. Returns its name, `prefix` and a random
   * part. The startup script may have asked for it already.
   */
  readonly own: (prefix: string) => Effect.Effect<string, never, Scope.Scope>
  /** Wait for a lock and hold it until the scope closes. */
  readonly hold: (lock: string) => Effect.Effect<void, never, Scope.Scope>
  /** The locks that some page of this extension holds now. */
  readonly held: Effect.Effect<ReadonlySet<string>>
  /** Each time the page becomes visible again. */
  readonly visible: Stream.Stream<void>
}

const hold = (lock: string) =>
  Effect.acquireRelease(
    Effect.sync(() => requestLock(lock)),
    ({ release }) => Effect.sync(release),
  ).pipe(Effect.flatMap(({ granted }) => Effect.promise(() => granted)))

export const browserRecovery = (id: string): Recovery => ({
  own: (prefix) =>
    Effect.gen(function* () {
      const early = yield* reuseLock(id)
      if (early !== null) return early
      const name = prefix + crypto.randomUUID()
      yield* hold(name)
      return name
    }),
  copies: {
    keys: () => Object.keys(localStorage),
    get: (key) => localStorage.getItem(key),
    set: (key, copy) => {
      try {
        localStorage.setItem(key, copy)
        return true
      } catch {
        return false
      }
    },
    remove: (key) => localStorage.removeItem(key),
  },
  hold,
  held: Effect.map(
    Effect.promise(() => navigator.locks.query()),
    ({ held = [] }) => new Set(held.flatMap(({ name }) => name ?? [])),
  ),
  visible: Stream.fromEventListener(document, "visibilitychange").pipe(
    Stream.filter(() => document.visibilityState === "visible"),
    Stream.map(() => undefined),
  ),
})
