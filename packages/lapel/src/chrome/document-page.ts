import {
  Effect,
  Equal,
  Exit,
  type Fiber,
  Option,
  Queue,
  Result,
  Schema,
  Semaphore,
  Stream,
} from "effect"
import type { DocumentEditor, DocumentOptions, DocumentSession, DocumentState } from "./document.ts"
import type { Recovery } from "./recovery.ts"
import type { StorageError, StorageField } from "./storage.ts"

/** One version of the document. Without `json` its schema can't encode it, so it can't be stored. */
interface Version<A> {
  readonly value: A
  readonly json: Schema.Json | undefined
}

/** Content that may not be stored yet. localStorage holds the same under `key`, if it fits. */
interface Draft<A> {
  readonly key: string
  /** Stored versions it can replace: the one it grew from, then what the latest save would store. */
  replaces: readonly Version<A>[]
  /** Null while there's nothing to recover. */
  content: Version<A> | null
  /** Whether localStorage holds the latest content. */
  kept: boolean
}

interface Open<A> {
  /** The stored version `content` grew from. */
  base: Version<A>
  /** What the page shows, saved or not. */
  content: Version<A>
  draft: Draft<A>
  /** This page's own edits that aren't in `content`. The next save adds them. */
  left: readonly Draft<A>[]
  phase: "Idle" | "Waiting" | "Saving"
  /** The user has to choose between `content` and this. */
  theirs: Version<A> | null
  failure: StorageError | null
  /** The initial content should have been stored but wasn't. */
  owed: boolean
  /** Storage changed during a save. */
  outdated: boolean
  /** Look at storage now, without waiting for a pause. */
  due: boolean
}

interface Editor<A> {
  readonly replace: (content: A, options: { readonly undoable: boolean }) => boolean
  attached: boolean
  /** What it shows. An edit grows from this, whatever the page has moved on to. */
  shown: Version<A>
  replacing: boolean
  /** An edit reported while it was replacing its content. */
  during: Version<A> | null
  /** Its edits while the page's document can't take them. */
  stray: Draft<A> | null
}

export interface DocumentAccess<A> {
  /** Names the lock around every read, decision and write of the document. */
  readonly lock: string
  readonly prefix: string
  readonly encode: (value: A) => Effect.Effect<Schema.Json | undefined, StorageError>
  readonly decode: (json: Schema.Json) => Effect.Effect<StorageField<A> | undefined>
  readonly failure: (reason: StorageError["reason"]) => StorageError
  readonly read: Effect.Effect<StorageField<A>, StorageError>
  readonly write: (value: A) => Effect.Effect<void, StorageError>
  readonly changes: Stream.Stream<StorageField<A> | undefined>
  readonly recovery: Recovery
}

export interface DocumentPage<A> {
  readonly session: DocumentSession<A>
  readonly editor: DocumentEditor<A>
}

const same = (a: Schema.Json | undefined, b: Schema.Json | undefined) =>
  a !== undefined && b !== undefined && Equal.equals(a, b)

/** A page can leave several copies. One lock, named like the first, owns them all. */
const ownerOf = (key: string) => key.replace(/~\d+$/, "")

/** One page's view of a document, shared by its commands, subscriptions and editors. */
export function documentPage<A>({
  lock,
  prefix,
  encode,
  decode,
  failure,
  read,
  write,
  changes,
  recovery: { copies, hold, held, visible },
}: DocumentAccess<A>): DocumentPage<A> {
  const parseCopy = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({ replaces: Schema.Array(Schema.Json), content: Schema.Json }),
    ),
  )
  let current: Open<A> | null = null
  /** The newest editor, even after it's detached. */
  let latest: Editor<A> | null = null
  /** This page's edits from outside an open document, for the next one to adopt. */
  const strays = new Set<Draft<A>>()
  let owner = prefix + crypto.randomUUID()
  let made = 0
  let wake = () => {}
  let startTimer = () => {}
  const followers = new Set<() => void>()
  // One stream at a time keeps the document. The rest follow it.
  const driver = Semaphore.makeUnsafe(1)

  const publish = () => {
    for (const follower of followers) follower()
  }
  const exclusively = <T, E>(effect: Effect.Effect<T, E>) =>
    Effect.scoped(Effect.andThen(hold(lock), effect))

  function version(value: A): Version<A> {
    const json = Effect.runSyncExit(encode(value))
    return { value, json: Exit.isSuccess(json) ? json.value : undefined }
  }

  /** What a stored field holds. Null if that's nothing. */
  const versionOf = (field: StorageField<A>, isEmpty: (stored: A) => boolean) =>
    field._tag === "Present" && !isEmpty(field.value) ? version(field.value) : null

  const isEdited = ({ content, base }: Open<A>) => !same(content.json, base.json)

  const newDraft = (base: Version<A>): Draft<A> => ({
    key: made++ ? `${owner}~${made}` : owner,
    replaces: [base],
    content: null,
    kept: false,
  })

  /**
   * Write the recovery copy before returning. If it doesn't fit, the last one that did stays, since
   * old edits are better than none if the save fails too.
   */
  function keep(draft: Draft<A>, content: Version<A>) {
    draft.content = content
    const replaces = draft.replaces.flatMap(({ json }) => (json === undefined ? [] : [json]))
    draft.kept =
      content.json !== undefined &&
      copies.set(draft.key, JSON.stringify({ replaces, content: content.json }))
  }

  /** `saved` is stored now. Forget the draft unless it's newer. */
  function settle(draft: Draft<A>, saved: Version<A>) {
    draft.replaces = [saved]
    if (draft.content && !same(draft.content.json, saved.json)) return
    draft.content = null
    copies.remove(draft.key)
  }

  /** `content` grows from the stored `base` from now on. */
  function rebase(open: Open<A>, base: Version<A>, content: Version<A>) {
    open.base = base
    open.content = content
    open.draft.content = null
    settle(open.draft, base)
    if (isEdited(open)) keep(open.draft, content)
  }

  /** Accept one edit. Everything here ends before it returns. */
  function take(editor: Editor<A>, content: Version<A>) {
    const before = editor.shown
    if (same(before.json, content.json)) return
    editor.shown = content
    const open = current
    if (!open || editor !== latest) {
      if (!editor.stray || !strays.has(editor.stray)) editor.stray = newDraft(before)
      strays.add(editor.stray)
      keep(editor.stray, content)
      return
    }
    if (before !== open.content) {
      // The page holds a version this editor never showed, so it has to count as someone else's.
      if (open.draft.content) open.left = [...open.left, open.draft]
      open.draft = newDraft(before)
      open.base = before
      open.theirs = null
      open.owed = false
      open.due = true
    }
    open.content = content
    keep(open.draft, content)
    if (!open.theirs) {
      if (open.phase === "Idle") {
        open.phase = "Waiting"
        startTimer()
      }
      // Only the save can keep this edit, so don't wait for more.
      if (!open.draft.kept) open.due = true
    }
    wake()
    publish()
  }

  function takeReported(editor: Editor<A>) {
    const { during } = editor
    editor.during = null
    if (during) take(editor, during)
  }

  /** Have an editor show `content`. False if it refused, and then nothing has changed. */
  function replace(editor: Editor<A>, content: Version<A>, undoable: boolean) {
    let shown = false
    editor.replacing = true
    try {
      shown = editor.replace(content.value, { undoable })
    } finally {
      editor.replacing = false
      if (!shown) takeReported(editor)
    }
    if (shown) editor.shown = content
    return shown
  }

  /** Move the page to `content`, which includes the stored `saved`. */
  function show(open: Open<A>, content: Version<A>, saved: Version<A>, undoable: boolean) {
    const editor = latest?.attached ? latest : null
    if (editor && !replace(editor, content, undoable)) return false
    rebase(open, saved, content)
    if (editor) takeReported(editor)
    return true
  }

  /** An editor that opened with something else catches up, or its next edit starts a conflict. */
  function align(open: Open<A>, editor: Editor<A>) {
    if (same(editor.shown.json, open.content.json)) editor.shown = open.content
    else if (replace(editor, open.content, false)) takeReported(editor)
  }

  /**
   * Add what closed pages, and this page's own `drafts`, left behind to the stored version. Call
   * `forget` once the result is stored. Until then the copies stay where they are.
   */
  const adopt = (
    saved: Version<A> | null,
    drafts: readonly Draft<A>[],
    merge: DocumentOptions<A>["merge"],
  ) =>
    Effect.gen(function* () {
      let content = saved
      const add = (replaces: readonly (Schema.Json | undefined)[], left: Version<A>) => {
        if (left.json === undefined) return false
        const now = content
        if (now && same(now.json, left.json)) return true
        const outdated = !now || replaces.some((earlier) => same(earlier, now.json))
        const next = outdated ? left : version(merge(now.value, left.value))
        // A combination that can't be stored would block every later save.
        if (next.json === undefined) return false
        content = next
        return true
      }
      const adopted: (() => void)[] = []
      const own = new Set([...strays, ...(current?.left ?? [])].map(({ key }) => key))
      const keys = copies.keys().filter((key) => key.startsWith(prefix) && !own.has(key))
      const owners = keys.length ? yield* held : undefined
      for (const key of keys) {
        if (owners?.has(ownerOf(key))) continue
        const text = copies.get(key)
        const copy = Option.getOrUndefined(parseCopy(text))
        const field = copy && (yield* decode(copy.content))
        if (field?._tag !== "Present" || !add(copy?.replaces ?? [], version(field.value))) continue
        adopted.push(() => {
          // A page can still write its copy after its document closed.
          if (copies.get(key) === text) copies.remove(key)
        })
      }
      for (const draft of drafts) {
        const left = draft.content
        // Another page adopts a copy once its owner lets go of it.
        const taken = draft.kept && copies.get(draft.key) === null
        if (
          !left ||
          !(
            taken ||
            add(
              draft.replaces.map(({ json }) => json),
              left,
            )
          )
        )
          continue
        adopted.push(() => {
          if (draft.content === left) settle(draft, left)
        })
      }
      return {
        content,
        forget: Effect.sync(() => {
          for (const remove of adopted) remove()
        }),
      }
    })

  const readVersion = (isEmpty: (stored: A) => boolean) =>
    Effect.gen(function* () {
      const field = yield* read
      if (field._tag === "Malformed") return yield* Effect.fail(failure("Malformed"))
      const found = versionOf(field, isEmpty)
      if (found && found.json === undefined) return yield* Effect.fail(failure("EncodeFailed"))
      return found
    })

  const refusal = (attempt: Effect.Effect<void, StorageError>) =>
    Effect.match(attempt, { onFailure: (error) => error, onSuccess: () => null })

  const load = (
    key: string,
    { initial, writeInitial = false, isEmpty = () => false, merge }: DocumentOptions<A>,
  ) =>
    Effect.gen(function* () {
      const found = yield* readVersion(isEmpty)
      const scanned = new Map([...strays].map((draft) => [draft, draft.content]))
      const { content, forget } = yield* adopt(found, [...scanned.keys()], merge)

      function begin(
        base: Version<A>,
        content: Version<A>,
        failure: StorageError | null = null,
        owed = false,
      ) {
        owner = key
        made = 0
        const left = [...strays].filter(({ content }) => content)
        strays.clear()
        const open: Open<A> = {
          base,
          content,
          draft: newDraft(base),
          left,
          phase: "Idle",
          theirs: null,
          failure,
          owed,
          outdated: false,
          // An edit reported since the copies were read.
          due: left.some((draft) => draft.content !== scanned.get(draft)),
        }
        rebase(open, base, content)
        current = open
        if (latest?.attached && !open.due) align(open, latest)
        return open
      }

      if (!content || isEmpty(content.value)) {
        const first = version(initial)
        const refused = writeInitial ? yield* refusal(write(initial)) : null
        yield* forget
        return begin(first, first, refused, refused !== null)
      }
      if (found && same(content.json, found.json)) {
        yield* forget
        return begin(found, found)
      }
      const refused = yield* refusal(write(content.value))
      if (!refused) {
        yield* forget
        return begin(content, content)
      }
      // The recovered edits open as this page's own.
      const open = begin(found ?? version(initial), content, refused)
      if (open.draft.kept) yield* forget
      return open
    })

  /**
   * Compare the page's content with the stored version and write only if nobody else has changed
   * that. Returns the version that's stored now, which is `content` itself if it's saved.
   */
  const save = (
    { base, content, draft, left, owed }: Open<A>,
    { isEmpty = () => false, merge }: DocumentOptions<A>,
  ) =>
    Effect.gen(function* () {
      const found = yield* readVersion(isEmpty)
      const saved = found ?? base
      const adopted = yield* adopt(saved, left, merge)
      // Another page's edits go in first, so they count as its change.
      const now = adopted.content ?? saved
      if (same(now.json, content.json)) {
        if (now !== saved || (!found && owed)) yield* write(now.value)
        settle(draft, content)
        yield* adopted.forget
        return content
      }
      const isOurs =
        same(now.json, base.json) ||
        // A save that seemed to fail can still have been stored.
        (now === saved && draft.replaces.some(({ json }) => same(json, saved.json)))
      if (isOurs) {
        // The page may close before it hears how this went, so a copy can replace either version.
        draft.replaces = [now, content]
        if (draft.content) keep(draft, draft.content)
        yield* write(content.value)
        settle(draft, content)
        yield* adopted.forget
        return content
      }
      if (now !== saved) yield* write(now.value)
      yield* adopted.forget
      return now
    })

  const sync = (open: Open<A>, options: DocumentOptions<A>) =>
    Effect.gen(function* () {
      const { base, content, draft } = open
      open.phase = "Saving"
      open.due = false
      open.outdated = false
      publish()
      const result = yield* Effect.result(exclusively(save(open, options)))
      open.phase = "Idle"
      open.left = open.left.filter(({ content }) => content)
      if (open.draft !== draft || open.base !== base) {
        // An editor that was behind reported an edit, so this result is about other content.
        open.due = true
      } else if (Result.isFailure(result)) {
        // A failed look at an unedited document has nothing to tell the user.
        open.failure = open.owed || isEdited(open) ? result.failure : null
      } else {
        const saved = result.success
        open.failure = null
        open.owed = false
        if (saved === content) {
          open.base = content
          open.due = isEdited(open)
        } else if (isEdited(open)) open.theirs = saved
        // If the editor refuses, the stored version stays as it is and the next edit conflicts.
        else show(open, saved, saved, false)
      }
      if (open.outdated) open.due = true
      publish()
    })

  /** Keep the choice about the newest version. Only the user settles a conflict. */
  const look = (open: Open<A>, { isEmpty = () => false }: DocumentOptions<A>) =>
    Effect.gen(function* () {
      const { theirs } = open
      open.due = false
      const result = yield* Effect.result(readVersion(isEmpty))
      if (open.theirs !== theirs || Result.isFailure(result) || !result.success) return
      open.theirs = result.success
      publish()
    })

  const check = () => {
    if (current?.phase !== "Idle") return
    current.due = true
    wake()
  }

  function close() {
    const open = current
    if (!open) return
    current = null
    for (const draft of [...open.left, open.draft]) if (draft.content) strays.add(draft)
    if (latest?.shown === open.content) latest.stray = open.draft
  }

  const drive = (options: DocumentOptions<A>): Effect.Effect<never, StorageError> =>
    Effect.scoped(
      Effect.gen(function* () {
        const key = prefix + crypto.randomUUID()
        const signal = yield* Queue.sliding<void>(1)
        const signalled = Queue.take(signal)
        let heard: Version<A> | null = null
        yield* hold(key)
        yield* Effect.addFinalizer(() => Effect.sync(close))
        const context = yield* Effect.context<never>()
        let timer: Fiber.Fiber<void> | null = null
        const stopTimer = Effect.sync(() => timer?.interruptUnsafe())
        yield* Effect.addFinalizer(() => stopTimer)
        yield* changes.pipe(
          Stream.runForEach((field) =>
            Effect.sync(() => {
              const stored = field && versionOf(field, options.isEmpty ?? (() => false))
              if (!stored) return
              heard = stored
              const open = current
              if (!open) return
              if (open.phase === "Idle") {
                // This page hears of its own saves too.
                if (!same(stored.json, (open.theirs ?? open.base).json)) check()
              } else if (!same(stored.json, open.content.json)) open.outdated = true
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        )
        const open = yield* exclusively(load(key, options))
        wake = () => {
          Queue.offerUnsafe(signal, undefined)
        }
        // Counts from the edit itself, however busy the page is afterwards.
        startTimer = () => {
          timer = Effect.runForkWith(context)(
            Effect.andThen(
              Effect.sleep(options.saveAfter ?? "300 millis"),
              Effect.sync(() => {
                open.due = true
                wake()
              }),
            ),
          )
        }
        const changed = heard as Version<A> | null
        if (changed && !same(changed.json, open.base.json)) open.due = true
        publish()
        yield* visible.pipe(
          Stream.runForEach(() => Effect.sync(check)),
          Effect.forkScoped({ startImmediately: true }),
        )
        while (true) {
          if (!open.due) yield* signalled
          else if (open.theirs) yield* look(open, options)
          else yield* Effect.andThen(stopTimer, sync(open, options))
        }
      }),
    )

  function describe(open: Open<A>): DocumentState<A> {
    const { base, content, draft, theirs, failure, owed, phase } = open
    const isEditedNow = isEdited(open)
    const shared = {
      content: content.value,
      saved: base.value,
      recoverable: !isEditedNow || draft.kept,
    }
    if (theirs) return { ...shared, _tag: "Conflict", theirs: theirs.value }
    if (phase === "Saving" && (owed || isEditedNow)) return { ...shared, _tag: "Saving" }
    if (phase === "Idle" && failure) return { ...shared, _tag: "Failed", failure }
    return { ...shared, _tag: isEditedNow ? "Unsaved" : "Saved" }
  }

  return {
    session: {
      open: (options) =>
        Stream.callback<void, StorageError>(
          (queue) =>
            Effect.gen(function* () {
              const follow = () => {
                if (current) Queue.offerUnsafe(queue, undefined)
              }
              yield* Effect.acquireRelease(
                Effect.sync(() => followers.add(follow)),
                () => Effect.sync(() => followers.delete(follow)),
              )
              follow()
              return yield* driver.withPermit(drive(options))
            }),
          { bufferSize: 1, strategy: "sliding" },
        ).pipe(Stream.flatMap(() => (current ? Stream.succeed(describe(current)) : Stream.empty))),
      retry: () => Effect.sync(check),
      resolve: (choice) =>
        Effect.sync(() => {
          const open = current
          const theirs = open?.theirs
          if (!open || !theirs) return false
          if (choice === "mine") rebase(open, theirs, open.content)
          else {
            const next =
              choice === "theirs" ? theirs : version(choice(open.content.value, theirs.value))
            if (next.json === undefined || !show(open, next, theirs, true)) return false
          }
          open.theirs = null
          open.failure = null
          open.due = isEdited(open)
          wake()
          publish()
          return true
        }),
    },
    editor: {
      attach: ({ content, replace }) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const editor: Editor<A> = {
              replace,
              attached: true,
              shown: version(content),
              replacing: false,
              during: null,
              stray: null,
            }
            latest = editor
            if (current) align(current, editor)
            return editor
          }),
          (editor) =>
            Effect.sync(() => {
              editor.attached = false
            }),
        ).pipe(
          Effect.map((editor) => ({
            edit: (content: A) =>
              Effect.sync(() => {
                const next = version(content)
                if (editor.replacing) editor.during = next
                else take(editor, next)
              }),
          })),
        ),
    },
  }
}
