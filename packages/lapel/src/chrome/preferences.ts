import { Cause, Effect, Equal, Exit, Fiber, Option, Queue, Schema, Stream } from "effect"
import * as Binding from "../binding.ts"
import { absent, preferencesId, preferencesReadId } from "./page-sessions.ts"
import { preparable } from "./preparation.ts"
import {
  recordCodec,
  type Storage,
  type StorageChanges,
  StorageError,
  type StorageField,
  type StorageFields,
  type StoragePatch,
  type StorageSnapshot,
} from "./storage.ts"

type Store<F extends StorageFields> = ReturnType<typeof Storage.record<F>>
/** Every field of a record, decoded. */
export type StorageValues<F extends StorageFields> = { readonly [K in keyof F]: F[K]["Type"] }

export interface PreferencesState<A> {
  /** Stored values, defaults for the rest, and this page's edits on top. */
  readonly values: A
  /** Fields whose stored value can't be read. Shown as defaults and left alone until edited. */
  readonly malformed: readonly (keyof A)[]
  /** Edits storage refused. Still shown in `values`. */
  readonly unsaved: readonly (keyof A)[]
  /**
   * Why storage refused an edit in `unsaved`, or else why the last read failed. The first lasts
   * until those fields are saved, edited again or changed elsewhere, the second until a read works.
   */
  readonly failure: StorageError | null
}

export interface PreferencesSession<A> {
  /** Load, then follow this page's edits and every other context until the stream ends. Never fails. */
  readonly states: Stream.Stream<PreferencesState<A>>
  /**
   * Send only these fields to storage before returning control. The result also appears in
   * `states`. A value the field's schema can't encode fails with EncodeFailed and changes nothing.
   */
  readonly edit: (patch: Partial<A>) => Effect.Effect<void, StorageError>
  /** Write the refused fields again. A field changed elsewhere since then keeps the newer value. */
  readonly retry: () => Effect.Effect<void, StorageError>
}

/** The latest edit of one field, shown until a read made after its write replaces it. */
interface Edit {
  readonly value: unknown
  /** The edits written together. A retry keeps them together. */
  readonly group: object
  status: "writing" | "written" | "refused"
  /** Kept while a refused edit is written again. */
  failure: StorageError | null
  /** What storage held before this edit, if known. Any other value there is newer. */
  base: StorageField<unknown> | undefined
  /** When the write ended. Only a read that started later can include it. */
  settled: number
}

function describe<F extends StorageFields>(
  keys: readonly (keyof F & string)[],
  defaults: StorageValues<F>,
  stored: (key: string) => StorageField<unknown> | undefined,
  edits?: ReadonlyMap<string, Edit>,
  readFailure: StorageError | null = null,
): PreferencesState<StorageValues<F>> {
  const values: Record<string, unknown> = { ...defaults }
  const malformed: (keyof F & string)[] = []
  const unsaved: (keyof F & string)[] = []
  let failure = readFailure
  for (const key of keys) {
    const field = stored(key)
    const edit = edits?.get(key)
    if (edit) {
      values[key] = edit.value
      if (edit.failure) {
        unsaved.push(key)
        failure = edit.failure
      }
    } else if (field?._tag === "Present") values[key] = field.value
    else if (field?._tag === "Malformed") malformed.push(key)
  }
  // Every key was decoded or edited with its own field's type.
  return { values: values as StorageValues<F>, malformed, unsaved, failure }
}

interface Access<F extends StorageFields> {
  readonly read: () => Effect.Effect<StorageSnapshot<F>, StorageError>
  readonly write: (patch: StoragePatch<F>) => Effect.Effect<void, StorageError>
  readonly changes: Stream.Stream<StorageChanges<F>>
}

function makeSession<F extends StorageFields>(
  store: Store<F>,
  keys: readonly (keyof F & string)[],
  defaults: StorageValues<F>,
  { read, write, changes }: Access<F>,
): PreferencesSession<StorageValues<F>> {
  const { encode, decodeChanges, failure } = store[recordCodec]
  const stored = new Map<string, StorageField<unknown>>()
  const edits = new Map<string, Edit>()
  /** Writes in flight per field. */
  const writing = new Map<string, number>()
  /** Fields that changed while one of this page's writes to them was in flight. */
  const disturbed = new Set<string>()
  /** Announced since the last read, in case the next one fails. */
  const announced = new Map<string, StorageField<unknown>>()
  const followers = new Set<{ readonly changed: () => void; readonly stale: () => void }>()
  let readFailure: StorageError | null = null
  let clock = 0
  let applied = 0

  const publish = () => {
    for (const { changed } of followers) changed()
  }

  function apply(fields: Iterable<readonly [string, StorageField<unknown>]>, started: number) {
    for (const [key, field] of fields) {
      stored.set(key, field)
      const edit = edits.get(key)
      if (!edit) continue
      const known = edit.base
      edit.base ??= field
      // Whether this read came before or after the write is unknown.
      if (writing.has(key) || started < edit.settled) continue
      if (edit.status === "written" || (known && !Equal.equals(known, field))) edits.delete(key)
    }
  }

  /**
   * Reads are the only source of stored values, since the order between a change event and this
   * page's own write is unknown. An event only says that it's time to read again.
   */
  const load = Effect.suspend(() => {
    const started = ++clock
    const before = new Map(announced)
    return read().pipe(
      Effect.tap((fields) =>
        Effect.sync(() => {
          if (started < applied) return
          applied = started
          readFailure = null
          for (const [key, field] of before) if (announced.get(key) === field) announced.delete(key)
          apply(Object.entries(fields), started)
        }),
      ),
      Effect.tapError((error) =>
        Effect.sync(() => {
          readFailure = error
          apply(announced, started)
          announced.clear()
        }),
      ),
      Effect.ensuring(Effect.sync(publish)),
    )
  })

  function settle(
    group: ReadonlyMap<string, Edit>,
    sent: Partial<Record<string, StorageField<unknown>>>,
    error: StorageError | null,
  ) {
    let stale = false
    for (const [key, edit] of group) {
      const others = (writing.get(key) ?? 1) - 1
      if (others) writing.set(key, others)
      else {
        writing.delete(key)
        stale = disturbed.delete(key) || stale
      }
      const latest = edits.get(key)
      if (latest === edit) {
        edit.status = error ? "refused" : "written"
        edit.failure = error
        edit.settled = ++clock
      } else if (latest && !error) latest.base = sent[key]
    }
    publish()
    // Storage works again, so the fields that couldn't be read may be readable now.
    if (stale || (!error && readFailure)) for (const follower of followers) follower.stale()
  }

  /** The browser's own call runs before this yields, so writes leave in the order of the edits. */
  const send = (group: ReadonlyMap<string, Edit>, patch: StoragePatch<F>) =>
    Effect.gen(function* () {
      const encoded = yield* encode(patch)
      const sent = yield* decodeChanges(
        new Map(Object.entries(encoded).map(([key, value]) => [key, { value }])),
      )
      for (const [key, edit] of group) {
        edit.status = "writing"
        edits.set(key, edit)
        writing.set(key, (writing.get(key) ?? 0) + 1)
      }
      publish()
      // Detached, because interrupting the caller can't take back what the browser was sent.
      return yield* write(patch).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() =>
            settle(
              group,
              sent,
              Exit.isSuccess(exit)
                ? null
                : Option.getOrElse(Cause.findErrorOption(exit.cause), () => failure("WriteFailed")),
            ),
          ),
        ),
        Effect.forkDetach({ startImmediately: true }),
      )
    })

  const edit = (patch: Partial<StorageValues<F>>) =>
    Effect.gen(function* () {
      const group = new Map<string, Edit>()
      for (const [key, value] of Object.entries(patch)) {
        const previous = edits.get(key)
        const base =
          previous?.status === "written"
            ? ({ _tag: "Present", value: previous.value } as const)
            : previous
              ? previous.base
              : stored.get(key)
        group.set(key, { value, group, status: "writing", failure: null, base, settled: 0 })
      }
      if (group.size) yield* Fiber.join(yield* send(group, patch))
    })

  const retry = () =>
    Effect.gen(function* () {
      yield* load
      const groups = new Map<object, Map<string, Edit>>()
      for (const [key, edit] of edits) {
        if (edit.status !== "refused") continue
        const group = groups.get(edit.group) ?? new Map<string, Edit>()
        groups.set(edit.group, group.set(key, edit))
      }
      const writes: Fiber.Fiber<void, StorageError>[] = []
      for (const group of groups.values()) {
        const patch = Object.fromEntries([...group].map(([key, { value }]) => [key, value]))
        // The values came from an earlier patch of the same fields.
        writes.push(yield* send(group, patch as StoragePatch<F>))
      }
      yield* Effect.forEach(writes, Fiber.join, { concurrency: "unbounded", discard: true })
    })

  const states: Stream.Stream<PreferencesState<StorageValues<F>>> = Stream.callback<void>(
    (queue) =>
      Effect.gen(function* () {
        let loaded = false
        const reads = yield* Queue.sliding<void>(1)
        const follower = {
          changed: () => {
            if (loaded) Queue.offerUnsafe(queue, undefined)
          },
          stale: () => {
            Queue.offerUnsafe(reads, undefined)
          },
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => followers.add(follower)),
          () => Effect.sync(() => followers.delete(follower)),
        )
        yield* changes.pipe(
          Stream.runForEach((fields) =>
            Effect.sync(() => {
              for (const [key, field] of Object.entries(fields)) {
                announced.set(key, field)
                if (writing.has(key)) disturbed.add(key)
                else follower.stale()
              }
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* Effect.ignore(load)
        loaded = true
        follower.changed()
        return yield* Effect.forever(Effect.andThen(Queue.take(reads), Effect.ignore(load)))
      }),
    { bufferSize: 1, strategy: "sliding" },
  ).pipe(
    Stream.map(() => describe<F>(keys, defaults, (key) => stored.get(key), edits, readFailure)),
    Stream.changesWith((before, after) => Equal.equals(before, after)),
  )

  return { states, edit, retry }
}

const sessionEngine: typeof makeSession =
  globalThis.__LAPEL_PREFERENCES__ === "read" ? absent : makeSession

function bindPreferences<F extends StorageFields>(
  store: Store<F>,
  keys: readonly (keyof F & string)[],
  defaults: StorageValues<F>,
) {
  const { changes, read, write } = store
  // Each command and subscription resolves its own bindings, but they all get the same stream.
  const sessions = new WeakMap<object, PreferencesSession<StorageValues<F>>>()
  // Both begin with the record's own read.
  const prepared = (id: string) =>
    preparable(id, { read: { id: `${store.id}/read`, area: store.area, keys } })
  return {
    /** One read. Never writes. */
    read: Object.assign(
      Binding.compose(
        preferencesReadId(store.id),
        ["content", "popup", "newtab", "worker"],
        { read },
        ({ read }) =>
          () =>
            Effect.map(read(), (fields) => describe<F>(keys, defaults, (key) => fields[key])),
      ),
      prepared(preferencesReadId(store.id)),
    ),
    session: Object.assign(
      Binding.compose(
        preferencesId(store.id),
        ["popup", "newtab", "content"],
        { read, write, changes },
        (access) => {
          const session =
            sessions.get(access.changes) ?? sessionEngine(store, keys, defaults, access)
          sessions.set(access.changes, session)
          return session
        },
      ),
      prepared(preferencesId(store.id)),
    ),
  }
}

/** For a script whose plan has no preferences. Using them anyway fails when they're bound. */
const unbound = () => ({ read: Binding.handle(absent), session: Binding.handle(absent) })

const bind =
  globalThis.__LAPEL_PREFERENCES__ === false
    ? // The builder saw that nothing in this script resolves these.
      (unbound as unknown as typeof bindPreferences)
    : bindPreferences

/** Defaults, edits and failures over a record's own keys. Declares no storage of its own. */
export function preferences<F extends StorageFields>(
  store: Store<F>,
  { defaults }: { readonly defaults: StorageValues<NoInfer<F>> },
) {
  type A = StorageValues<F>
  // The record's own keys, which it types as plain strings.
  const keys = store.keys as readonly (keyof F & string)[]
  const names = Schema.Array(Schema.Literals(keys))
  const State = Schema.Struct({
    values: Schema.Struct(store[recordCodec].fields),
    malformed: names,
    unsaved: names,
    failure: Schema.NullOr(StorageError),
  }) as unknown as Schema.Codec<PreferencesState<A>, unknown>
  return { defaults: defaults as A, State, ...bind<F>(store, keys, defaults) }
}
