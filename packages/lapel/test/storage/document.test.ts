import { expect, test } from "bun:test"
import * as Browser from "@lapeljs/core/browser"
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect"
import { pageOf } from "../../src/chrome/document.ts"
import { type DocumentCopy, MemoryRecovery } from "../../src/chrome/document-fixture.ts"
import { backing, commit } from "../../src/chrome/record-fixture.ts"
import { after, refused, run, Saved, settle, storageHost, unreadable } from "./pages.ts"

const Note = Browser.Storage.document(Saved, "note", { recovery: "draft:" })
type State = Browser.DocumentState<string>
type Host = ReturnType<typeof storageHost>["host"]
type Options = Partial<Browser.DocumentOptions<string>>

const merge = (stored: string, recovered: string) => `${stored}+${recovered}`

/** One browser profile. Its pages share storage, localStorage and locks. */
function profile(note?: unknown, copies: readonly DocumentCopy[] = []) {
  const shared = backing(note === undefined ? [] : [["note", note]])
  let fits = true
  const recovery = new MemoryRecovery(() => fits)
  copies.forEach((copy, index) => recovery.leave(`draft:left-${index}`, copy))

  const page = Effect.fnUntraced(function* (
    options: Options = {},
    prepare: (host: Host) => void = () => {},
  ) {
    const { host, overrides } = storageHost(shared)
    prepare(host)
    overrides.set(Note[pageOf].recovery, recovery)
    const { session, editor } = Note[pageOf].resolve(overrides)
    const states: State[] = []
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const open = (more: Options = {}) =>
      session.open({ initial: "initial", merge, ...options, ...more }).pipe(
        Stream.runForEach((state) => Effect.sync(() => states.push(state))),
        Effect.forkIn(scope, { startImmediately: true }),
      )
    const fiber = yield* open()
    yield* settle
    /** Attach an editor that shows what it's told, and records it. */
    const attach = Effect.fnUntraced(function* (content = states.at(-1)?.content ?? "") {
      const shown: [string, boolean][] = []
      const control = { shown, content, refuse: false, edits: 0 }
      const { edit } = yield* editor.attach({
        content,
        replace: (content, { undoable }) => {
          if (control.refuse) return false
          shown.push([content, undoable])
          control.content = content
          return true
        },
      })
      return Object.assign(control, {
        /** As an editor's own callback does. */
        type: (content: string) => {
          control.content = content
          Effect.runSync(edit(content))
        },
      })
    })
    return {
      host,
      session,
      editor,
      states,
      fiber,
      open,
      attach,
      state: () => states.at(-1),
      close: Effect.andThen(Scope.close(scope, Exit.void), settle),
    }
  })

  return {
    page,
    recovery,
    stored: () => shared.items.get("note"),
    store: (note: unknown) => commit(shared, [["note", note]]),
    copies: () => [...recovery.items.values()].map((copy): DocumentCopy => JSON.parse(copy)),
    fits: (value: boolean) => {
      fits = value
    },
  }
}

const pause = after("300 millis")

test("a saved document opens without a write", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      expect(page.states).toEqual([
        { _tag: "Saved", content: "text", saved: "text", recoverable: true },
      ])
      expect(page.host.writes).toEqual([])
    }),
  ))

test("nothing stored opens the initial content and stores it only if asked", () =>
  run(
    Effect.gen(function* () {
      for (const note of [undefined, ""]) {
        const isEmpty = (stored: string) => stored === ""
        const later = profile(note)
        const quiet = yield* later.page({ isEmpty })
        expect(quiet.state()).toMatchObject({ _tag: "Saved", content: "initial" })
        expect(later.stored()).toBe(note)

        const once = profile(note)
        yield* once.page({ isEmpty, writeInitial: true })
        expect(once.stored()).toBe("initial")
      }
    }),
  ))

test("a refused initial write shows the content as Failed and retry stores it", () =>
  run(
    Effect.gen(function* () {
      const browser = profile()
      const page = yield* browser.page({ writeInitial: true }, (host) => {
        host.beforeWrite = refused
      })
      expect(page.state()).toMatchObject({
        _tag: "Failed",
        content: "initial",
        failure: { reason: "WriteFailed" },
      })
      yield* pause
      expect(page.host.writes).toHaveLength(1)
      yield* page.session.retry()
      yield* settle
      expect([page.host.writes.length, page.state()?._tag]).toEqual([2, "Failed"])
      page.host.beforeWrite = Effect.void
      yield* page.session.retry()
      yield* settle
      expect(page.state()?._tag).toBe("Saved")
      expect(browser.stored()).toBe("initial")
    }),
  ))

test("an unreadable document fails to open and nothing is written or adopted", () =>
  run(
    Effect.gen(function* () {
      const copy = { replaces: ["text"], content: "left" }
      for (const [note, reason] of [
        [5, "Malformed"],
        ["text", "ReadFailed"],
      ] as const) {
        const browser = profile(note, [copy])
        const page = yield* browser.page({ writeInitial: true }, (host) => {
          if (reason === "ReadFailed") host.beforeRead = unreadable
        })
        expect(yield* Effect.flip(Fiber.join(page.fiber))).toMatchObject({ reason })
        expect([page.states, page.host.writes]).toEqual([[], []])
        expect([browser.stored(), browser.copies()]).toEqual([note, [copy]])
      }
    }),
  ))

test("an edit is copied before it returns, then saved after one pause", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const editor = yield* page.attach()
      editor.type("text 1")
      expect(browser.copies()).toEqual([{ replaces: ["text"], content: "text 1" }])
      yield* after("200 millis")
      editor.type("text 2")
      yield* settle
      expect(browser.stored()).toBe("text")
      expect(page.state()).toEqual({
        _tag: "Unsaved",
        content: "text 2",
        saved: "text",
        recoverable: true,
      })
      // Later edits join the save instead of putting it off.
      yield* after("100 millis")
      expect(browser.stored()).toBe("text 2")
      expect(page.host.writes).toEqual([{ note: "text 2" }])
      expect(page.state()?._tag).toBe("Saved")
      expect(browser.copies()).toEqual([])
    }),
  ))

test("during a save the copy can replace both versions, and newer edits stay in it", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const editor = yield* page.attach()
      const landed = yield* Deferred.make<void>()
      page.host.beforeWrite = Deferred.await(landed)
      editor.type("half")
      yield* pause
      expect(page.state()?._tag).toBe("Saving")
      expect(browser.copies()).toEqual([{ replaces: ["text", "half"], content: "half" }])
      editor.type("whole")
      expect(browser.copies()).toEqual([{ replaces: ["text", "half"], content: "whole" }])

      const second = yield* Deferred.make<void>()
      page.host.beforeWrite = Deferred.await(second)
      yield* Deferred.succeed(landed, undefined)
      yield* settle
      expect(browser.stored()).toBe("half")
      expect(browser.copies()).toEqual([{ replaces: ["half", "whole"], content: "whole" }])
      yield* Deferred.succeed(second, undefined)
      yield* settle
      expect(browser.stored()).toBe("whole")
      expect(browser.copies()).toEqual([])
      expect(page.state()?._tag).toBe("Saved")
    }),
  ))

test("a refused save keeps the edit, never retries by itself and never grows its copy", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const editor = yield* page.attach()
      page.host.beforeWrite = refused
      for (let round = 0; round < 5; round++) {
        editor.type(`edit ${round}`)
        yield* pause
        expect(page.state()).toMatchObject({ _tag: "Failed", failure: { reason: "WriteFailed" } })
        yield* page.session.retry()
        yield* settle
        expect(browser.copies()).toEqual([
          { replaces: ["text", `edit ${round}`], content: `edit ${round}` },
        ])
      }
      const attempts = page.host.writes.length
      yield* after("1 hour")
      expect(page.host.writes).toHaveLength(attempts)
      page.host.beforeWrite = Effect.void
      yield* page.session.retry()
      yield* settle
      expect([browser.stored(), browser.copies(), page.state()?._tag]).toEqual([
        "edit 4",
        [],
        "Saved",
      ])
    }),
  ))

test("a save that landed but was reported as refused doesn't conflict with itself", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const editor = yield* page.attach()
      page.host.afterWrite = Effect.suspend(() => {
        page.host.afterWrite = Effect.void
        editor.type("whole")
        return refused
      })
      editor.type("half")
      yield* pause
      expect(page.states.map(({ _tag }) => _tag)).not.toContain("Conflict")
      expect([browser.stored(), page.state()?._tag]).toEqual(["whole", "Saved"])
    }),
  ))

test("a change that lands while the document is being read or saved isn't missed", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      // Something that doesn't take turns, such as a worker with the record's own `write`.
      // The page hears of the change before its own call returns.
      const overwrite = (note: string) =>
        Effect.andThen(
          Effect.sync(() => browser.store(note)),
          settle,
        )
      const page = yield* browser.page({}, (host) => {
        host.afterRead = Effect.suspend(() => {
          host.afterRead = Effect.void
          return overwrite("during the read")
        })
      })
      yield* settle
      expect(page.state()).toMatchObject({ _tag: "Saved", content: "during the read" })

      const editor = yield* page.attach()
      page.host.afterWrite = overwrite("during the save")
      editor.type("mine")
      yield* pause
      expect(page.state()).toMatchObject({ _tag: "Saved", content: "during the save" })
      expect(editor.shown).toEqual([["during the save", false]])
      expect(browser.stored()).toBe("during the save")
    }),
  ))

test("a page without edits follows another and doesn't write", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const [first, second] = [yield* browser.page(), yield* browser.page()]
      const [mine, theirs] = [yield* first.attach(), yield* second.attach()]
      mine.type("one")
      yield* pause
      expect(theirs.shown).toEqual([["one", false]])
      expect(second.state()).toMatchObject({ _tag: "Saved", content: "one", saved: "one" })
      theirs.type("one two")
      yield* pause
      expect(mine.shown).toEqual([["one two", false]])
      expect([first.host.writes, second.host.writes]).toEqual([
        [{ note: "one" }],
        [{ note: "one two" }],
      ])
    }),
  ))

const conflict = Effect.fnUntraced(function* () {
  const browser = profile("text")
  const page = yield* browser.page()
  const editor = yield* page.attach()
  editor.type("mine")
  browser.store("theirs")
  yield* pause
  expect(page.state()).toEqual({
    _tag: "Conflict",
    content: "mine",
    saved: "text",
    theirs: "theirs",
    recoverable: true,
  })
  expect(browser.stored()).toBe("theirs")
  expect(browser.copies()).toEqual([{ replaces: ["text"], content: "mine" }])
  return { browser, page, editor }
})

for (const [name, choice, stored, shown] of [
  ["mine", "mine", "mine", []],
  ["theirs", "theirs", "theirs", [["theirs", true]]],
  [
    "both",
    (mine: string, theirs: string) => `${theirs}/${mine}`,
    "theirs/mine",
    [["theirs/mine", true]],
  ],
] as const)
  test(`a conflict settled with ${name} is saved without a pause`, () =>
    run(
      Effect.gen(function* () {
        const { browser, page, editor } = yield* conflict()
        expect(yield* page.session.resolve(choice)).toBe(true)
        yield* settle
        expect(browser.stored()).toBe(stored)
        expect(editor.shown).toEqual(shown.map((one) => [...one]))
        expect(page.state()).toMatchObject({ _tag: "Saved", content: stored })
        expect(browser.copies()).toEqual([])
        expect(yield* page.session.resolve(choice)).toBe(false)
      }),
    ))

test("a conflict stays open even if the other page takes its change back", () =>
  run(
    Effect.gen(function* () {
      const { browser, page } = yield* conflict()
      browser.store("text")
      yield* after("1 hour")
      expect(page.state()).toMatchObject({ _tag: "Conflict", content: "mine", theirs: "text" })
      expect(browser.stored()).toBe("text")
    }),
  ))

test("a conflict offers the newest version, and one that changes after the choice asks again", () =>
  run(
    Effect.gen(function* () {
      const { browser, page, editor } = yield* conflict()
      editor.type("mine too")
      browser.store("newer")
      yield* after("1 hour")
      expect(page.state()).toMatchObject({
        _tag: "Conflict",
        content: "mine too",
        theirs: "newer",
      })
      expect(browser.stored()).toBe("newer")

      const read = yield* Deferred.make<void>()
      page.host.beforeRead = Deferred.await(read)
      expect(yield* page.session.resolve("mine")).toBe(true)
      yield* settle
      browser.store("newest")
      yield* Deferred.succeed(read, undefined)
      yield* settle
      expect(page.state()).toMatchObject({
        _tag: "Conflict",
        content: "mine too",
        theirs: "newest",
      })
      expect(browser.stored()).toBe("newest")
    }),
  ))

for (const [name, stored, copies, wanted] of [
  ["the version it grew from", "text", [["text"]], "left"],
  ["a save that was under way", "half", [["text", "half"]], "left"],
  ["the same content", "left", [["text"]], "left"],
  ["another page's version", "there", [["text"]], "there+left"],
  ["nothing", undefined, [["text"]], "left"],
  ["two closed pages", "text", [["text"], ["text"]], "left+left 2"],
] as const)
  test(`copies left by closed pages are added to ${name}`, () =>
    run(
      Effect.gen(function* () {
        const browser = profile(
          stored,
          copies.map((replaces, index) => ({
            replaces,
            content: index ? `left ${index + 1}` : "left",
          })),
        )
        const page = yield* browser.page()
        expect(page.states).toEqual([
          { _tag: "Saved", content: wanted, saved: wanted, recoverable: true },
        ])
        expect(browser.stored()).toBe(wanted)
        expect(browser.copies()).toEqual([])
      }),
    ))

test("copies that can't be read or don't belong to the document stay where they are", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const others = { "draft:broken": "{", "draft:old": '{"replaces":[],"content":4}', other: "x" }
      for (const [key, copy] of Object.entries(others)) browser.recovery.items.set(key, copy)
      const page = yield* browser.page()
      expect(page.state()).toMatchObject({ _tag: "Saved", content: "text" })
      expect(Object.fromEntries(browser.recovery.items)).toEqual(others)
    }),
  ))

test("recovered edits open even while they can't be saved", () =>
  run(
    Effect.gen(function* () {
      for (const fits of [true, false]) {
        const copy = { replaces: ["text"], content: "left" }
        const browser = profile("text", [copy])
        browser.fits(fits)
        const page = yield* browser.page({}, (host) => {
          host.beforeWrite = refused
        })
        expect(page.state()).toMatchObject({
          _tag: "Failed",
          content: "left",
          saved: "text",
          recoverable: fits,
        })
        expect(browser.copies()).toEqual([copy])
        yield* after("1 hour")
        expect(page.host.writes).toHaveLength(1)
        page.host.beforeWrite = Effect.void
        yield* page.session.retry()
        yield* settle
        expect([browser.stored(), browser.copies()]).toEqual(["left", []])
      }
    }),
  ))

test("an open page's copy is left alone until that page is gone", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const [first, second] = [yield* browser.page(), yield* browser.page()]
      const mine = yield* first.attach()
      const theirs = yield* second.attach()
      first.host.beforeWrite = refused
      mine.type("mine")
      yield* pause
      browser.recovery.show(false)
      browser.recovery.show(true)
      yield* settle
      expect([browser.stored(), theirs.shown]).toEqual(["text", []])

      yield* first.close
      expect(browser.copies()).toHaveLength(1)
      browser.recovery.show(false)
      browser.recovery.show(true)
      yield* settle
      expect([browser.stored(), theirs.shown]).toEqual(["mine", [["mine", false]]])
      expect(browser.copies()).toEqual([])
    }),
  ))

test("a copy its closed page rewrites while it's being adopted is kept", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text", [{ replaces: ["text"], content: "left" }])
      const written = yield* Deferred.make<void>()
      const page = yield* browser.page({}, (host) => {
        host.afterWrite = Deferred.await(written)
      })
      const rewritten = { replaces: ["text"], content: "left, then more" }
      browser.recovery.leave("draft:left-0", rewritten)
      yield* Deferred.succeed(written, undefined)
      yield* settle
      expect(page.state()).toMatchObject({ _tag: "Saved", content: "left" })
      expect(browser.copies()).toEqual([rewritten])
    }),
  ))

test("another page's copy outlives a save that couldn't add it", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const copy = { replaces: ["text"], content: "left" }
      browser.recovery.leave("draft:left", copy)
      page.host.beforeWrite = refused
      browser.recovery.show(false)
      browser.recovery.show(true)
      yield* settle
      expect([browser.stored(), browser.copies()]).toEqual(["text", [copy]])
    }),
  ))

test("two pages closed with refused edits lose neither", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const pages = [yield* browser.page(), yield* browser.page()]
      for (const [index, page] of pages.entries()) {
        page.host.beforeWrite = refused
        const editor = yield* page.attach()
        editor.type(`page ${index}`)
      }
      yield* pause
      for (const page of pages) yield* page.close
      const next = yield* browser.page()
      expect(next.state()).toMatchObject({ _tag: "Saved", content: "page 0+page 1" })
    }),
  ))

test("an edit without room for a copy is saved at once, and the last copy that fitted stays", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const editor = yield* page.attach()
      page.host.beforeWrite = refused
      editor.type("fits")
      browser.fits(false)
      editor.type("too big")
      yield* settle
      expect(page.state()).toMatchObject({ _tag: "Failed", content: "too big", recoverable: false })
      expect(browser.copies()).toEqual([{ replaces: ["text"], content: "fits" }])
      page.host.beforeWrite = Effect.void
      editor.type("still too big")
      yield* settle
      expect(browser.stored()).toBe("still too big")
      expect(page.state()).toMatchObject({ _tag: "Saved", recoverable: true })
      expect(browser.copies()).toEqual([])
    }),
  ))

for (const landed of [false, true])
  test(`closing during a save that ${landed ? "landed" : "didn't land"} frees its lock and loses nothing`, () =>
    run(
      Effect.gen(function* () {
        const browser = profile("text")
        const page = yield* browser.page()
        const editor = yield* page.attach()
        page.host[landed ? "afterWrite" : "beforeWrite"] = Effect.never
        editor.type("half")
        yield* pause
        editor.type("whole")
        yield* page.close
        expect(yield* browser.recovery.held).toEqual(new Set())
        expect(browser.stored()).toBe(landed ? "half" : "text")
        const next = yield* browser.page()
        expect(next.state()).toMatchObject({ _tag: "Saved", content: "whole" })
        expect(browser.copies()).toEqual([])
      }),
    ))

test("a page closed while it waits for the lock leaves the queue", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const scope = yield* Scope.make()
      yield* Scope.provide(browser.recovery.hold("lapel:document:Saved:note"), scope)
      const waiting = yield* browser.page()
      expect(waiting.states).toEqual([])
      yield* waiting.close
      yield* Scope.close(scope, Exit.void)
      expect((yield* browser.page()).state()?._tag).toBe("Saved")
    }),
  ))

test("a version that becomes unreadable is never overwritten", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const editor = yield* page.attach()
      browser.store(5)
      editor.type("mine")
      yield* pause
      expect(page.state()).toMatchObject({ _tag: "Failed", failure: { reason: "Malformed" } })
      expect(browser.stored()).toBe(5)
      expect(browser.copies()).toEqual([{ replaces: ["text"], content: "mine" }])
    }),
  ))

test("a removed or emptied document keeps its content and the next edit saves over it", () =>
  run(
    Effect.gen(function* () {
      for (const nothing of [undefined, ""]) {
        const browser = profile("text")
        const page = yield* browser.page({ isEmpty: (stored) => stored === "" })
        const editor = yield* page.attach()
        browser.store(nothing)
        yield* page.session.retry()
        yield* settle
        expect(page.state()).toMatchObject({ _tag: "Saved", content: "text" })
        expect([editor.shown, page.host.writes]).toEqual([[], []])
        editor.type("text again")
        yield* pause
        expect([browser.stored(), page.state()?._tag]).toEqual(["text again", "Saved"])
      }
    }),
  ))

test("a failed look tells the user only about edits", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const editor = yield* page.attach()
      page.host.beforeRead = unreadable
      yield* page.session.retry()
      yield* settle
      expect(page.state()?._tag).toBe("Saved")
      editor.type("mine")
      yield* pause
      expect(page.state()).toMatchObject({ _tag: "Failed", failure: { reason: "ReadFailed" } })
    }),
  ))

test("an editor that refuses to follow keeps both versions", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const editor = yield* page.attach()
      editor.refuse = true
      browser.store("theirs")
      yield* settle
      expect(browser.stored()).toBe("theirs")
      editor.type("text mine")
      yield* pause
      expect(page.state()).toMatchObject({
        _tag: "Conflict",
        content: "text mine",
        theirs: "theirs",
      })
      expect(yield* page.session.resolve("theirs")).toBe(false)
      expect(page.state()?._tag).toBe("Conflict")
      expect(browser.stored()).toBe("theirs")
      editor.refuse = false
      expect(yield* page.session.resolve("theirs")).toBe(true)
      expect(editor.content).toBe("theirs")
    }),
  ))

test("an editor that attaches late catches up before its first edit", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      browser.store("theirs")
      yield* settle
      const editor = yield* page.attach("text")
      expect(editor.shown).toEqual([["theirs", false]])
      editor.type("theirs and mine")
      yield* pause
      expect([browser.stored(), page.state()?._tag]).toEqual(["theirs and mine", "Saved"])
    }),
  ))

test("an edit by an editor that couldn't catch up conflicts with what it never showed", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      browser.store("theirs")
      yield* settle
      const shown: string[] = []
      const { edit } = yield* page.editor.attach({
        content: "text",
        replace: (content) => {
          shown.push(content)
          return false
        },
      })
      expect(shown).toEqual(["theirs"])
      yield* edit("text mine")
      yield* settle
      expect(page.state()).toMatchObject({
        _tag: "Conflict",
        content: "text mine",
        theirs: "theirs",
      })
      expect(browser.stored()).toBe("theirs")
    }),
  ))

test("unsaved work an editor refuses to show isn't lost to that editor's edits", () =>
  run(
    Effect.gen(function* () {
      for (const fits of [true, false]) {
        const browser = profile("text")
        const page = yield* browser.page()
        const old = yield* page.attach()
        page.host.beforeWrite = refused
        browser.fits(fits)
        old.type("unsaved work")
        yield* settle
        page.host.beforeWrite = Effect.void
        const { edit } = yield* page.editor.attach({ content: "text", replace: () => false })
        yield* edit("text mine")
        yield* pause
        expect(browser.stored()).toBe("unsaved work")
        expect(page.state()).toMatchObject({
          _tag: "Conflict",
          content: "text mine",
          theirs: "unsaved work",
        })
      }
    }),
  ))

test("edits reported while the editor replaces its content are kept", () =>
  run(
    Effect.gen(function* () {
      for (const accepts of [true, false]) {
        const browser = profile("text")
        const page = yield* browser.page()
        const { edit } = yield* page.editor.attach({
          content: "text",
          replace: (content) => {
            Effect.runSync(edit(`${accepts ? content : "text"}!`))
            return accepts
          },
        })
        browser.store("theirs")
        yield* pause
        expect(page.state()).toMatchObject(
          accepts
            ? { _tag: "Saved", content: "theirs!" }
            : { _tag: "Conflict", content: "text!", theirs: "theirs" },
        )
      }
    }),
  ))

test("an editor attached before the document opens keeps its early edits", () =>
  run(
    Effect.gen(function* () {
      for (const stored of ["text", "theirs"]) {
        const browser = profile(stored)
        const lock = yield* Scope.make()
        yield* Scope.provide(browser.recovery.hold("lapel:document:Saved:note"), lock)
        const page = yield* browser.page()
        const editor = yield* page.attach("text")
        editor.type("text early")
        expect(browser.copies()).toEqual([{ replaces: ["text"], content: "text early" }])
        yield* Scope.close(lock, Exit.void)
        yield* settle
        const wanted = stored === "text" ? "text early" : "theirs+text early"
        expect(page.state()).toMatchObject({ _tag: "Saved", content: wanted })
        expect([browser.stored(), editor.content]).toEqual([wanted, wanted])
        expect(browser.copies()).toEqual([])
      }
    }),
  ))

test("an edit made while the document's first write is under way is added to it", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text", [{ replaces: ["text"], content: "left" }])
      const landed = yield* Deferred.make<void>()
      const page = yield* browser.page({}, (host) => {
        host.beforeWrite = Deferred.await(landed)
      })
      const editor = yield* page.attach("text")
      editor.type("text early")
      yield* Deferred.succeed(landed, undefined)
      yield* settle
      expect(browser.stored()).toBe("left+text early")
      expect(editor.content).toBe("left+text early")
      expect(page.state()?._tag).toBe("Saved")
    }),
  ))

test("the newest editor wins, and what the old one reports later is only copied", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const old = yield* page.attach()
      old.type("text old")
      const next = yield* page.attach("text")
      expect(next.shown).toEqual([["text old", false]])
      next.type("text next")
      old.type("text old flushed")
      old.type("text old flushed twice")
      yield* pause
      expect([browser.stored(), page.state()?._tag]).toEqual(["text next", "Saved"])
      expect(old.shown).toEqual([])
      expect(browser.copies()).toEqual([
        { replaces: ["text old"], content: "text old flushed twice" },
      ])
      yield* page.close
      expect((yield* browser.page()).state()).toMatchObject({
        content: "text next+text old flushed twice",
      })
    }),
  ))

test("an edit after detaching doesn't throw and is saved", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const scope = yield* Scope.make()
      const editor = yield* Scope.provide(page.attach(), scope)
      yield* Scope.close(scope, Exit.void)
      editor.type("text")
      expect(browser.copies()).toEqual([])
      editor.type("flushed")
      yield* pause
      expect([browser.stored(), browser.copies()]).toEqual(["flushed", []])
    }),
  ))

test("edits after the document closes are copied and adopted by the next open", () =>
  run(
    Effect.gen(function* () {
      for (const edited of [false, true]) {
        const browser = profile("text")
        const page = yield* browser.page()
        const editor = yield* page.attach()
        if (edited) editor.type("before")
        yield* page.close
        editor.type("after")
        editor.type("long after")
        yield* after("1 hour")
        expect(browser.stored()).toBe("text")
        expect(browser.copies()).toEqual([{ replaces: ["text"], content: "long after" }])
        expect((yield* browser.page()).state()?.content).toBe("long after")
        expect(browser.copies()).toEqual([])
      }
    }),
  ))

test("a page can open its document again, and a second open follows the first", () =>
  run(
    Effect.gen(function* () {
      const browser = profile("text")
      const page = yield* browser.page()
      const editor = yield* page.attach()
      editor.type("one")
      const states: State[] = []
      yield* page.session.open({ initial: "", merge }).pipe(
        Stream.runForEach((state) => Effect.sync(() => states.push(state))),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* settle
      expect(states).toEqual([
        { _tag: "Unsaved", content: "one", saved: "text", recoverable: true },
      ])
      yield* page.close
      yield* settle
      // The second took over and saved what the first left.
      expect(states.at(-1)).toMatchObject({ _tag: "Saved", content: "one" })
      expect([browser.stored(), browser.copies()]).toEqual(["one", []])
      editor.type("two")
      yield* pause
      expect(browser.stored()).toBe("two")
    }),
  ))
