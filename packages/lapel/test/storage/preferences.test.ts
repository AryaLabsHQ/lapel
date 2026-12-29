import { expect, test } from "bun:test"
import * as Browser from "@lapeljs/core/browser"
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect"
import { Bindings, resolve } from "../../src/binding.ts"
import { backing, commit } from "../../src/chrome/record-fixture.ts"
import { recordCodec, StorageError } from "../../src/chrome/storage.ts"
import { type Patch, refused, run, Saved, settle, storageHost, unreadable } from "./pages.ts"

const defaults = { note: "default", size: 1 }
const Preferences = Browser.Storage.preferences(Saved, { defaults })
type State = Browser.PreferencesState<typeof defaults>

const limited = Effect.fail(Saved[recordCodec].failure("WriteFailed", "WriteRate"))

function profile(raw: Record<string, unknown> = {}) {
  const shared = backing(Object.entries(raw))
  const page = Effect.fnUntraced(function* (
    prepare: (host: ReturnType<typeof storageHost>["host"]) => void = () => {},
  ) {
    const { host, overrides } = storageHost(shared)
    prepare(host)
    const bound = Effect.provideService(
      resolve({ session: Preferences.session, read: Preferences.read }, "popup"),
      Bindings,
      {
        mode: "live",
        host: "popup",
        allowed: new Set([
          "StorageRecord/Saved/preferences",
          "StorageRecord/Saved/preferences/read",
          "StorageRecord/Saved/read",
          "StorageRecord/Saved/write",
          "StorageRecord/Saved/changes",
        ]),
        overrides,
      },
    )
    // Each command resolves its own bindings.
    const { session, read } = yield* bound
    expect((yield* bound).session).toBe(session)
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const follow = Effect.fnUntraced(function* () {
      const states: State[] = []
      yield* session.states.pipe(
        Stream.runForEach((state) => Effect.sync(() => states.push(state))),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      return states
    })
    return {
      host,
      session,
      read,
      follow,
      /** Run as a concurrent command does, and keep its outcome. */
      edit: (patch: Patch) =>
        Effect.forkIn(Effect.exit(session.edit(patch)), scope, { startImmediately: true }),
      close: Scope.close(scope, Exit.void),
    }
  })
  return {
    page,
    stored: () => Object.fromEntries(shared.items),
    store: (items: Record<string, unknown>) => commit(shared, Object.entries(items)),
  }
}

const saved = (values: Partial<typeof defaults> = {}): State => ({
  values: { ...defaults, ...values },
  malformed: [],
  unsaved: [],
  failure: null,
})

test("stored values fill in for defaults, and unreadable ones are named and left alone", () =>
  run(
    Effect.gen(function* () {
      const browser = profile({ note: 5, size: "3" })
      const page = yield* browser.page()
      const states = yield* page.follow()
      yield* settle
      const state = { ...saved({ size: 3 }), malformed: ["note"] }
      expect(states).toEqual([state as State])
      expect(yield* page.read()).toEqual(state as State)
      yield* page.session.edit({ size: 4 })
      yield* settle
      expect(browser.stored()).toEqual({ note: 5, size: "4" })
      expect(states.at(-1)).toEqual({ ...state, values: { ...state.values, size: 4 } } as State)
      yield* page.session.edit({ note: "fixed" })
      yield* settle
      expect(states.at(-1)).toEqual(saved({ note: "fixed", size: 4 }))
    }),
  ))

test("edits leave at once, in order, with only their own fields", () =>
  run(
    Effect.gen(function* () {
      const browser = profile({ note: "stored" })
      const page = yield* browser.page((host) => {
        host.beforeWrite = Effect.never
      })
      // Nothing has been read yet, as in a popup that opens and closes.
      yield* page.edit({ size: 2 })
      yield* page.edit({ size: 3 })
      yield* page.edit({ note: "mine" })
      expect(page.host.writes).toEqual([{ size: "2" }, { size: "3" }, { note: "mine" }])
      yield* page.session.edit({})
      expect(page.host.writes).toHaveLength(3)
    }),
  ))

test("an edit made before the first read finishes is kept", () =>
  run(
    Effect.gen(function* () {
      for (const result of [Effect.void, refused]) {
        const read = yield* Deferred.make<void>()
        const page = yield* profile({ note: "stored", size: "9" }).page((host) => {
          host.afterRead = Deferred.await(read)
          host.beforeWrite = result
        })
        const states = yield* page.follow()
        yield* settle
        yield* page.edit({ note: "mine" })
        yield* settle
        expect(states).toEqual([])
        yield* Deferred.succeed(read, undefined)
        yield* settle
        expect(states.at(-1)).toMatchObject({
          values: { note: "mine", size: 9 },
          unsaved: result === refused ? ["note"] : [],
        })
      }
    }),
  ))

test("other pages follow an edit, and a page's own edit shows before it's stored", () =>
  run(
    Effect.gen(function* () {
      const browser = profile()
      const [first, second] = [yield* browser.page(), yield* browser.page()]
      const [mine, theirs] = [yield* first.follow(), yield* second.follow()]
      yield* settle
      const landed = yield* Deferred.make<void>()
      first.host.beforeWrite = Deferred.await(landed)
      yield* first.edit({ size: 2 })
      yield* settle
      expect([mine.at(-1), theirs.at(-1)]).toEqual([saved({ size: 2 }), saved()])
      yield* Deferred.succeed(landed, undefined)
      yield* settle
      expect([mine, theirs]).toEqual([
        [saved(), saved({ size: 2 })],
        [saved(), saved({ size: 2 })],
      ])
      browser.store({ size: undefined })
      yield* settle
      expect(mine.at(-1)).toEqual(saved())
    }),
  ))

for (const [name, order, wanted] of [
  ["before", ["theirs", "mine"], 2],
  ["after", ["mine", "theirs"], 7],
] as const)
  test(`another page's write that lands just ${name} this page's own is resolved by reading`, () =>
    run(
      Effect.gen(function* () {
        const browser = profile({ size: "1" })
        const page = yield* browser.page()
        const states = yield* page.follow()
        yield* settle
        const theirs = Effect.sync(() => browser.store({ size: "7" }))
        const heard = yield* Deferred.make<void>()
        page.host.beforeWrite = order[0] === "theirs" ? theirs : Effect.void
        page.host.afterWrite = Effect.andThen(
          order[0] === "mine" ? theirs : Effect.void,
          Deferred.await(heard),
        )
        yield* page.edit({ size: 2 })
        yield* settle
        expect(states.at(-1)).toEqual(saved({ size: 2 }))
        yield* Deferred.succeed(heard, undefined)
        yield* settle
        expect(states.at(-1)).toEqual(saved({ size: wanted }))
        expect(browser.stored()).toEqual({ size: String(wanted) })
        // Neither value ever flickers back.
        expect(states.map(({ values }) => values.size)).toEqual(wanted === 2 ? [1, 2] : [1, 2, 7])
      }),
    ))

test("a change during a read is read again", () =>
  run(
    Effect.gen(function* () {
      const browser = profile({ size: "1" })
      const read = yield* Deferred.make<void>()
      const page = yield* browser.page((host) => {
        host.afterRead = Deferred.await(read)
      })
      const states = yield* page.follow()
      yield* settle
      browser.store({ size: "2" })
      yield* Deferred.succeed(read, undefined)
      yield* settle
      expect(states.at(-1)).toEqual(saved({ size: 2 }))
    }),
  ))

test("a refused edit stays visible with its limit until retry saves it", () =>
  run(
    Effect.gen(function* () {
      const browser = profile({ size: "1" })
      const page = yield* browser.page()
      const states = yield* page.follow()
      yield* settle
      page.host.beforeWrite = limited
      expect(yield* Effect.flip(page.session.edit({ size: 2 }))).toMatchObject({
        reason: "WriteFailed",
        limit: "WriteRate",
      })
      yield* settle
      const unsaved = {
        values: { size: 2 },
        unsaved: ["size"],
        failure: { reason: "WriteFailed", limit: "WriteRate" },
      }
      expect(states.at(-1)).toMatchObject(unsaved)
      expect(yield* Effect.flip(page.session.retry())).toMatchObject({ limit: "WriteRate" })
      yield* settle
      expect(states.at(-1)).toMatchObject(unsaved)
      expect(page.host.writes).toHaveLength(2)

      page.host.beforeWrite = Effect.void
      yield* page.session.retry()
      yield* settle
      expect(states.at(-1)).toEqual(saved({ size: 2 }))
      expect(browser.stored()).toEqual({ size: "2" })
      yield* page.session.retry()
      expect(page.host.writes).toHaveLength(3)
    }),
  ))

test("a newer value from another page replaces a refused edit, and retry never overwrites it", () =>
  run(
    Effect.gen(function* () {
      for (const following of [true, false]) {
        const browser = profile({ note: "stored", size: "1" })
        const page = yield* browser.page()
        const states = yield* page.follow()
        yield* settle
        page.host.beforeWrite = refused
        yield* page.edit({ note: "mine", size: 2 })
        yield* settle
        // Without this the page would hear of the change before the retry.
        if (!following) yield* page.close
        browser.store({ size: "7" })
        if (following) {
          yield* settle
          expect(states.at(-1)).toMatchObject({
            values: { note: "mine", size: 7 },
            unsaved: ["note"],
          })
        }
        page.host.beforeWrite = Effect.void
        yield* page.session.retry()
        expect(browser.stored()).toEqual({ note: "mine", size: "7" })
        expect(page.host.writes.at(-1)).toEqual({ note: "mine" })
      }
    }),
  ))

test("a change heard while the refused write was under way counts as newer", () =>
  run(
    Effect.gen(function* () {
      const browser = profile({ size: "1" })
      const page = yield* browser.page()
      const states = yield* page.follow()
      yield* settle
      const heard = yield* Deferred.make<void>()
      page.host.beforeWrite = Effect.andThen(Deferred.await(heard), refused)
      yield* page.edit({ size: 2 })
      browser.store({ size: "7" })
      yield* settle
      yield* Deferred.succeed(heard, undefined)
      yield* settle
      expect(states.at(-1)).toEqual(saved({ size: 7 }))
    }),
  ))

test("an older refused write doesn't mark a newer edit of the same field", () =>
  run(
    Effect.gen(function* () {
      const browser = profile()
      const page = yield* browser.page()
      const states = yield* page.follow()
      yield* settle
      const [first, second] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      page.host.beforeWrite = Effect.andThen(Deferred.await(first), refused)
      yield* page.edit({ note: "old", size: 2 })
      page.host.beforeWrite = Deferred.await(second)
      yield* page.edit({ size: 3 })
      yield* Deferred.succeed(first, undefined)
      yield* settle
      expect(states.at(-1)).toMatchObject({ values: { note: "old", size: 3 }, unsaved: ["note"] })
      yield* Deferred.succeed(second, undefined)
      yield* settle
      expect(states.at(-1)).toMatchObject({ values: { note: "old", size: 3 }, unsaved: ["note"] })
      expect(browser.stored()).toEqual({ size: "3" })
    }),
  ))

test("this page's own earlier write isn't mistaken for a newer value", () =>
  run(
    Effect.gen(function* () {
      const browser = profile({ size: "1" })
      const page = yield* browser.page()
      const states = yield* page.follow()
      yield* settle
      const [first, second] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      page.host.beforeWrite = Deferred.await(first)
      yield* page.edit({ size: 2 })
      page.host.beforeWrite = Effect.andThen(Deferred.await(second), refused)
      yield* page.edit({ size: 3 })
      yield* Deferred.succeed(first, undefined)
      yield* settle
      yield* Deferred.succeed(second, undefined)
      yield* settle
      expect(browser.stored()).toEqual({ size: "2" })
      expect(states.at(-1)).toMatchObject({ values: { size: 3 }, unsaved: ["size"] })
    }),
  ))

test("a value the schema can't encode changes nothing", () =>
  run(
    Effect.gen(function* () {
      const page = yield* profile().page()
      const states = yield* page.follow()
      yield* settle
      const patch = { note: 5 } as unknown as Patch
      expect(yield* Effect.flip(page.session.edit(patch))).toMatchObject({
        reason: "EncodeFailed",
      })
      yield* settle
      expect(states).toEqual([saved()])
    }),
  ))

const failure = new StorageError({ key: "Saved", reason: "ReadFailed" })

test("a failed first read shows the defaults and stays visible until a read works", () =>
  run(
    Effect.gen(function* () {
      const browser = profile({ note: "stored" })
      const page = yield* browser.page((host) => {
        host.beforeRead = unreadable
      })
      const states = yield* page.follow()
      yield* settle
      expect(states).toEqual([{ ...saved(), failure }])
      // The event itself names the new value, even if reading it back fails too.
      browser.store({ size: "7" })
      yield* settle
      expect(states.at(-1)).toEqual({ ...saved({ size: 7 }), failure })
      expect(yield* Effect.flip(page.session.retry())).toEqual(failure)
      yield* settle
      expect(states.at(-1)).toEqual({ ...saved({ size: 7 }), failure })
      expect(yield* Effect.flip(page.read())).toEqual(failure)

      page.host.beforeRead = Effect.void
      yield* page.session.retry()
      yield* settle
      expect(states.at(-1)).toEqual(saved({ note: "stored", size: 7 }))
      expect(page.host.writes).toEqual([])
    }),
  ))

test("an edit that saves after a failed first read brings in the other stored values", () =>
  run(
    Effect.gen(function* () {
      for (const recovers of [true, false]) {
        const browser = profile({ note: "stored" })
        const page = yield* browser.page((host) => {
          host.beforeRead = unreadable
        })
        const states = yield* page.follow()
        yield* settle
        if (recovers) page.host.beforeRead = Effect.void
        const reads = page.host.reads
        yield* page.session.edit({ size: 2 })
        yield* settle
        expect(states.at(-1)).toEqual(
          recovers ? saved({ note: "stored", size: 2 }) : { ...saved({ size: 2 }), failure },
        )
        expect(page.host.reads - reads).toBeLessThanOrEqual(2)
      }
    }),
  ))

test("an edit that changes nothing in storage still brings back the other stored values", () =>
  run(
    Effect.gen(function* () {
      const page = yield* profile({ note: "stored", size: "2" }).page((host) => {
        host.beforeRead = unreadable
      })
      const states = yield* page.follow()
      yield* settle
      page.host.beforeRead = Effect.void
      // Storage announces nothing for this one.
      yield* page.session.edit({ size: 2 })
      yield* settle
      expect(states.at(-1)).toEqual(saved({ note: "stored", size: 2 }))
    }),
  ))

test("a read that started before an edit never brings the older value back", () =>
  run(
    Effect.gen(function* () {
      const browser = profile({ size: "1" })
      const page = yield* browser.page()
      const states = yield* page.follow()
      yield* settle
      const read = yield* Deferred.make<void>()
      page.host.afterRead = Deferred.await(read)
      browser.store({ note: "theirs" })
      yield* settle
      page.host.afterRead = Effect.void
      yield* page.session.edit({ size: 2 })
      const shown = states.length
      yield* Deferred.succeed(read, undefined)
      for (let turn = 0; turn < 60; turn++) {
        yield* Effect.yieldNow
        for (const { values } of states.slice(shown)) expect(values.size).toBe(2)
      }
      expect(states.at(-1)).toEqual(saved({ note: "theirs", size: 2 }))
    }),
  ))

test("a refused edit outlives the first read of the edit it followed", () =>
  run(
    Effect.gen(function* () {
      const page = yield* profile({ size: "1" }).page()
      const states = yield* page.follow()
      yield* settle
      const read = yield* Deferred.make<void>()
      page.host.beforeRead = Deferred.await(read)
      yield* page.session.edit({ size: 2 })
      page.host.beforeWrite = refused
      yield* Effect.flip(page.session.edit({ size: 3 }))
      yield* Deferred.succeed(read, undefined)
      yield* settle
      expect(states.at(-1)).toMatchObject({ values: { size: 3 }, unsaved: ["size"] })
    }),
  ))

test("fields edited together are retried together", () =>
  run(
    Effect.gen(function* () {
      const browser = profile()
      const page = yield* browser.page()
      yield* page.follow()
      yield* settle
      page.host.beforeWrite = refused
      yield* Effect.flip(page.session.edit({ note: "mine", size: 2 }))
      yield* Effect.flip(page.session.retry())
      page.host.beforeWrite = Effect.void
      yield* page.session.retry()
      expect(page.host.writes).toEqual(Array(3).fill({ note: "mine", size: "2" }))
      expect(browser.stored()).toEqual({ note: "mine", size: "2" })
    }),
  ))

test("leaving in the middle of a write still settles it for the next subscriber", () =>
  run(
    Effect.gen(function* () {
      const browser = profile()
      const page = yield* browser.page()
      yield* page.follow()
      yield* settle
      const landed = yield* Deferred.make<void>()
      page.host.beforeWrite = Effect.andThen(Deferred.await(landed), limited)
      const command = yield* page.edit({ size: 2 })
      yield* Fiber.interrupt(command)
      yield* Deferred.succeed(landed, undefined)
      yield* settle
      const [state] = yield* page.session.states.pipe(Stream.take(1), Stream.runCollect)
      // The browser's own answer, not the interruption.
      expect(state).toMatchObject({
        values: { size: 2 },
        unsaved: ["size"],
        failure: { limit: "WriteRate" },
      })
    }),
  ))
