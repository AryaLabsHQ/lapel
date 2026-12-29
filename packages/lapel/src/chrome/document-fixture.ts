import { Effect, Queue, Schema, Stream } from "effect"
import { type DocumentEditor, pageOf, type StorageDocument } from "./document.ts"
import type { Recovery } from "./recovery.ts"
import type { Fixture } from "./testing.ts"
import { FixtureError } from "./worker-fixture.ts"

/** What a page left in localStorage. Its `content` replaces any stored version in `replaces`. */
const Copy = Schema.Struct({ replaces: Schema.Array(Schema.Json), content: Schema.Json })
export type DocumentCopy = typeof Copy.Type
const decodeCopy = Schema.decodeUnknownSync(Schema.fromJsonString(Copy))

/** In-memory localStorage, Web Locks and visibility. Pages of one extension can share it. */
export class MemoryRecovery implements Recovery {
  readonly items = new Map<string, string>()
  readonly #waiting = new Map<string, (() => void)[]>()
  readonly #watchers = new Set<() => void>()
  #hidden = false
  readonly #fits: () => boolean

  constructor(fits: () => boolean = () => true) {
    this.#fits = fits
  }

  readonly copies: Recovery["copies"] = {
    keys: () => [...this.items.keys()],
    get: (key) => this.items.get(key) ?? null,
    set: (key, copy) => {
      if (!this.#fits()) return false
      this.items.set(key, copy)
      return true
    },
    remove: (key) => {
      this.items.delete(key)
    },
  }

  readonly own: Recovery["own"] = (prefix) => {
    const name = prefix + crypto.randomUUID()
    return Effect.as(this.hold(name), name)
  }

  readonly hold: Recovery["hold"] = (lock) =>
    Effect.gen({ self: this }, function* () {
      let release = () => {}
      yield* Effect.addFinalizer(() => Effect.sync(() => release()))
      yield* Effect.callback<void>((resume) => {
        const grant = () => resume(Effect.void)
        const queue = this.#waiting.get(lock) ?? []
        this.#waiting.set(lock, queue)
        queue.push(grant)
        release = () => {
          const holds = queue[0] === grant
          queue.splice(queue.indexOf(grant), 1)
          if (!queue.length) this.#waiting.delete(lock)
          else if (holds) queue[0]?.()
        }
        if (queue[0] === grant) grant()
      })
    })

  readonly held = Effect.sync(() => new Set(this.#waiting.keys()))

  readonly visible: Stream.Stream<void> = Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const watcher = () => {
          Queue.offerUnsafe(queue, undefined)
        }
        this.#watchers.add(watcher)
        return watcher
      }),
      (watcher) => Effect.sync(() => this.#watchers.delete(watcher)),
    ),
  )

  leave(key: string, copy: DocumentCopy) {
    this.items.set(key, JSON.stringify(copy))
  }

  show(visible: boolean) {
    const returned = visible && this.#hidden
    this.#hidden = !visible
    if (returned) for (const watcher of this.#watchers) watcher()
  }
}

/** Stand in for localStorage, Web Locks and visibility, holding what closed pages left behind. */
export function documentRecovery<A>(
  document: StorageDocument<A>,
  options: {
    readonly copies?: readonly DocumentCopy[]
    /** Copies don't fit for as long as this is true. */
    readonly failWrites?: boolean
  } = {},
): Fixture {
  const { recovery, prefix, id } = document[pageOf]
  return {
    name: `${id} recovery`,
    targets: [recovery],
    install: ({ overrides }) =>
      Effect.sync(() => {
        const memory = new MemoryRecovery(() => !options.failWrites)
        for (const copy of options.copies ?? []) memory.leave(prefix + crypto.randomUUID(), copy)
        overrides.set(recovery, memory)
      }),
  }
}

/** Act as the editor, the other pages and the browser around a mounted page's document. */
export const documentControls =
  <E, R>(
    { overrides }: { readonly overrides: ReadonlyMap<object, unknown> },
    settle: Effect.Effect<void, E, R>,
  ) =>
  <A>(document: StorageDocument<A>) => {
    const { recovery, prefix, id, resolve } = document[pageOf]
    const memory = Effect.suspend(() => {
      const found = overrides.get(recovery)
      return found instanceof MemoryRecovery
        ? Effect.succeed(found)
        : Effect.fail(new FixtureError({ message: `No documentRecovery fixture: ${id}` }))
    })
    const attach = (editor: Parameters<DocumentEditor<A>["attach"]>[0]) =>
      Effect.gen(function* () {
        yield* memory
        const { edit } = yield* resolve(overrides).editor.attach(editor)
        yield* settle
        return { edit: (content: A) => Effect.andThen(edit(content), settle) }
      })
    return {
      /**
       * Attach an editor as the page's mount would. This and the `edit` it returns resolve once the
       * page has reacted. The clock stays put, so advance it by `saveAfter` to save an edit.
       */
      attach,
      /** The copies left, whoever owns them. */
      copies: Effect.map(memory, ({ items }) =>
        [...items].flatMap(([key, copy]) => (key.startsWith(prefix) ? [decodeCopy(copy)] : [])),
      ),
      /** Leave a copy as a page that has since closed would. */
      leaveCopy: (copy: DocumentCopy) =>
        Effect.map(memory, (found) => found.leave(prefix + crypto.randomUUID(), copy)),
      /** Hide the page or show it again. Resolves once the page has reacted. */
      visible: (visible: boolean) =>
        Effect.andThen(
          Effect.map(memory, (found) => found.show(visible)),
          settle,
        ),
    }
  }
