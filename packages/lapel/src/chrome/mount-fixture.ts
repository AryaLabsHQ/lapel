/** What popup, newTab and overlay fixtures share: simulated state, its checks and its controls. */
import { type Context, Effect } from "effect"
import { TestHost } from "effect/ui/testing"
import * as Binding from "../binding.ts"
import { createRegistry, Registry, Resource } from "../resource.ts"
import type { Target } from "../target.ts"
import { closePopup, openShortcuts } from "./popup.ts"
import {
  type Backing,
  commit,
  readStorageCollection,
  readStorageRecord,
  refuseWrites,
} from "./record-fixture.ts"
import {
  recordCodec,
  type Storage,
  StorageError,
  type StorageFields,
  storageCodec,
} from "./storage.ts"
import { FixtureError } from "./worker-fixture.ts"

type Store<A> = ReturnType<typeof Storage<A>>
type RecordStore<F extends StorageFields> = ReturnType<typeof Storage.record<F>>
type Collection<A> = ReturnType<typeof Storage.collection<A>>
/** Where a fixture can mount. An overlay runs in the content host. */
type Page = "popup" | "newtab" | "content"
const labels = { popup: "popup", newtab: "new tab", content: "overlay" } as const

export function host() {
  return {
    attempts: 0,
    writes: [] as string[],
    backings: new Map<object, Backing>(),
    closed: 0,
    openedShortcuts: 0,
    overrides: new Map<object, unknown>(),
  }
}

export type Host = ReturnType<typeof host>

export interface Fixture {
  readonly name: string
  readonly targets: readonly object[]
  readonly install: (state: Host) => Effect.Effect<void, StorageError | FixtureError>
}

export function read<A>(state: Host, store: Store<A>) {
  const { key, decode } = store[storageCodec]
  return Effect.suspend(() => {
    const items = state.backings.get(store)?.items
    return items?.has(key)
      ? decode(items.get(key))
      : Effect.fail(new StorageError({ key, reason: "Missing" }))
  })
}

export const prepare = Effect.fnUntraced(function* (
  {
    definitions,
    owner,
  }: {
    readonly owner: object
    readonly definitions: readonly { readonly id: string; readonly uses: Binding.Uses<never> }[]
  },
  fixtures: readonly Fixture[],
  state: Host,
  page: Page,
  target?: Target,
) {
  const label = labels[page]
  const allowed = new Set<string>()
  const required = new Map<object, string>()
  const graph = createRegistry("BrowserTest", target)
  if (owner instanceof Resource) yield* owner.pipe(Effect.provideService(Registry, graph))
  for (const { id, uses } of definitions) {
    // Keep production host and resource checks while recording the exact handles to replace.
    const setup = Binding.resolveUses(uses, page).pipe(
      Effect.updateService(Binding.Bindings, (access) =>
        access.mode === "plan"
          ? ({
              ...access,
              record(capability) {
                access.record(capability)
                if (!capability.composite && capability.identity)
                  required.set(capability.identity, capability.id)
              },
            } satisfies typeof access)
          : access,
      ),
    )
    const ids = yield* Binding.discover(id, page, setup).pipe(
      Effect.provideService(Registry, graph),
    )
    for (const name of ids) allowed.add(name)
  }

  state.overrides.set(closePopup, () =>
    Effect.sync(() => {
      state.closed++
    }),
  )
  state.overrides.set(openShortcuts, () =>
    Effect.sync(() => {
      state.openedShortcuts++
    }),
  )
  for (const fixture of fixtures) {
    if (!fixture.targets.some((target) => required.has(target))) {
      return yield* new FixtureError({ message: `Unplanned ${label} fixture: ${fixture.name}` })
    }
    if (fixture.targets.some((target) => state.overrides.has(target))) {
      return yield* new FixtureError({ message: `Duplicate ${label} fixture: ${fixture.name}` })
    }
    yield* fixture.install(state)
  }
  for (const [target, name] of required) {
    if (!state.overrides.has(target))
      return yield* new FixtureError({ message: `Missing ${label} fixture: ${name}` })
  }
  return allowed
})

/** What a test reads and changes behind a mounted page. */
export function pageControls(state: Host, context: Context.Context<TestHost.TestHost>) {
  /** Another context writes to storage. Resolves once the page has reacted. */
  const inject = (
    store: { readonly id: string },
    updates: readonly (readonly [string, unknown])[],
  ) =>
    Effect.gen(function* () {
      const target = state.backings.get(store)
      if (!target) return yield* new FixtureError({ message: `No storage fixture: ${store.id}` })
      commit(target, updates)
      yield* TestHost.settle.pipe(Effect.provide(context))
    })

  return {
    clipboard: {
      attempts: Effect.sync(() => state.attempts),
      writes: Effect.sync(() => state.writes.slice()),
    },
    storage: {
      read: <A>(store: Store<A>) => read(state, store),
      readRecord: readStorageRecord(state),
      readCollection: readStorageCollection(state),
      /**
       * Refuse this store's writes from now on. Null accepts them again, even if the page opened
       * with `failWrites: "WriteFailed"`. `failWrites: "Defect"` can't be lifted.
       */
      refuseWrites: refuseWrites(state),
      /** Takes the stored form, such as `{ version, value }`. Undefined removes the key. */
      change: <A>(store: Store<A>, stored: unknown) =>
        inject(store, [[store[storageCodec].key, stored]]),
      /** Takes stored field values. An undefined field is removed. */
      changeRecord: <F extends StorageFields>(
        store: RecordStore<F> & { readonly [recordCodec]: unknown },
        stored: Partial<Record<keyof NoInfer<F>, unknown>>,
      ) => inject(store, Object.entries(stored)),
      /** Takes stored values by collection key. An undefined value removes its key. */
      changeCollection: <A>(store: Collection<A>, stored: Readonly<Record<string, unknown>>) =>
        inject(
          store,
          Object.entries(stored).map(([key, value]) => [store.prefix + key, value]),
        ),
    },
  }
}
