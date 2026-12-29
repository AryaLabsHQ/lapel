import { type Duration, Effect, Schema, type Scope, Stream } from "effect"
import * as Binding from "../binding.ts"
import { dropReads } from "../browser/prepared.ts"
import { make, PlanError, Registry } from "../resource.ts"
import { type DocumentPage, documentPage } from "./document-page.ts"
import { absent, documentId } from "./page-sessions.ts"
import { type Preparable, preparable } from "./preparation.ts"
import { browserRecovery, type Recovery } from "./recovery.ts"
import {
  recordCodec,
  type Storage,
  StorageError,
  type StorageFields,
  type StoragePatch,
} from "./storage.ts"

const pageHosts = ["popup", "newtab"] as const
type PageHost = (typeof pageHosts)[number]
const documentType = "Browser.Storage.document"
type Store<F extends StorageFields> = ReturnType<typeof Storage.record<F>>

export type DocumentState<A> = {
  /** What this page shows, saved or not. */
  readonly content: A
  /** The stored version `content` grew from. */
  readonly saved: A
  /** False while `content` is neither saved nor small enough for a recovery copy. Closing loses it. */
  readonly recoverable: boolean
} & (
  | { readonly _tag: "Saved" }
  /** Edited, waiting for a pause. */
  | { readonly _tag: "Unsaved" }
  | { readonly _tag: "Saving" }
  /** Nothing is retried until the next edit or `retry`. */
  | { readonly _tag: "Failed"; readonly failure: StorageError }
  /** Another page saved `theirs`, the newest version known, while this one had edits. */
  | { readonly _tag: "Conflict"; readonly theirs: A }
)

export interface DocumentOptions<A> {
  /** Shown when nothing is stored. */
  readonly initial: A
  /** Store `initial` at once instead of at the first edit. Default false. */
  readonly writeInitial?: boolean
  /** Stored values an earlier version used for "never saved". */
  readonly isEmpty?: (stored: A) => boolean
  /** Combine the stored version with what a closed page left behind, when both changed. */
  readonly merge: (stored: A, recovered: A) => A
  /** Pause before saving. Default 300 millis. */
  readonly saveAfter?: Duration.Input
}

export interface DocumentSession<A> {
  /**
   * Open the document and keep it saved until the stream ends. Fails with ReadFailed or Malformed
   * and writes nothing if the stored value can't be read. A second `open` on the same page follows
   * the first and takes over when that one ends.
   */
  readonly open: (options: DocumentOptions<A>) => Stream.Stream<DocumentState<A>, StorageError>
  /** Save again after a failure, or look for changes now. */
  readonly retry: () => Effect.Effect<void>
  /**
   * Settle a conflict. A function returns the combined version. False if there is none or the
   * editor refused.
   */
  readonly resolve: (
    choice: "mine" | "theirs" | ((mine: A, theirs: A) => A),
  ) => Effect.Effect<boolean>
}

export interface DocumentEditor<A> {
  /**
   * Connect an editor until the scope closes. The newest one attached is the one that follows the
   * document. `replace` can be called before this returns, so create the editor first.
   */
  readonly attach: (editor: {
    /** What the editor was opened with: the value it was given, not its own version of it. */
    readonly content: A
    /**
     * Show `content` without reporting an edit. Return false to refuse, leaving the editor as it
     * was. Keep undo only if `undoable`.
     */
    readonly replace: (content: A, options: { readonly undoable: boolean }) => boolean
  }) => Effect.Effect<
    {
      /**
       * Report an edit. Writes the recovery copy before returning, so it survives closing or
       * quitting at once. Synchronous: an editor's callback can use Effect.runSync. Before the
       * document opens, after it closes or once the editor is detached, only the copy is written,
       * and the next page to open the document adopts it.
       */
      readonly edit: (content: A) => Effect.Effect<void>
    },
    never,
    Scope.Scope
  >
}

/** @internal Reach a mounted page's session from its simulated bindings. */
export const pageOf = Symbol("lapel/documentPage")

export interface StorageDocument<A> {
  /** Use it in a component's model and messages. */
  readonly State: Schema.Codec<DocumentState<A>, unknown>
  /** For commands and subscriptions, shared by all of them on one page. */
  readonly session: Binding.Handle<PageHost, DocumentSession<A>> & Preparable<PageHost>
  /** For the mount that owns the editor, through the command table's `services`. */
  readonly editor: Binding.MountHandle<PageHost, DocumentEditor<A>>
  readonly [pageOf]: {
    readonly id: string
    readonly prefix: string
    readonly recovery: object
    readonly resolve: (overrides: ReadonlyMap<object, unknown>) => DocumentPage<A>
  }
}

/** The session and editor of one document, with the checks that planning runs. */
function bindDocument<F extends StorageFields, K extends keyof F & string>(
  store: Store<F>,
  field: K,
  recoveryPrefix: string | undefined,
): Omit<StorageDocument<F[K]["Type"]>, "State"> {
  type A = F[K]["Type"]
  const { name, encode, decodeChanges, failure } = store[recordCodec]
  const id = `${store.id}/${field}`
  const prefix = recoveryPrefix ?? `lapel:draft:${name}:${field}:`
  const owner = make(
    documentType,
    `${id}/document`,
    Effect.gen(function* () {
      const invalid = (reason: string) =>
        new PlanError({
          message: `Invalid document ${id}: ${reason}`,
          details: { code: "LAPEL_STORAGE_DOCUMENT", resource: store.id, field },
        })
      if (!store.keys.includes(field)) return yield* invalid("the record has no such field")
      if (store.area !== "local")
        return yield* invalid(
          "sync storage is too small and slow for a document. Use a local record",
        )
      if (typeof prefix !== "string" || !prefix) return yield* invalid("recovery can't be empty")
      const graph = yield* Registry
      for (const { type, value: other } of graph.nodes.values())
        if (
          type === documentType &&
          typeof other === "string" &&
          (other.startsWith(prefix) || prefix.startsWith(other))
        )
          return yield* invalid(`its copies would mix with another document's under ${other}`)
      return prefix
    }),
  )
  const recovery = Binding.handle<PageHost, Recovery>(() => ({
    id: documentId(id),
    owner,
    hosts: pageHosts,
    get: () => browserRecovery(documentId(id)),
  }))
  const { read, write, changes } = store
  const uses = { read, write, changes, recovery }
  // Each command and subscription resolves its own bindings, but they all get the same stream.
  const pages = new WeakMap<object, DocumentPage<A>>()
  const page = ({ read, write, changes, recovery }: Binding.Resolved<typeof uses, PageHost>) => {
    const known = pages.get(changes)
    if (known) return known
    const made = documentPage<A>({
      lock: `lapel:document:${name}:${field}`,
      prefix,
      failure,
      encode: (value) =>
        Effect.map(encode({ [field]: value } as StoragePatch<F>), (items) => items[field]),
      decode: (value) =>
        Effect.map(decodeChanges(new Map([[field, { value }]])), (items) => items[field]),
      read: Effect.map(
        Effect.suspend(() => {
          // A decision to write needs what's stored now, under the lock.
          dropReads(store.area, store.keys)
          return read()
        }),
        (items) => items[field],
      ),
      write: (value) => write({ [field]: value } as StoragePatch<F>),
      changes: Stream.map(changes, (items) => items[field]),
      recovery,
    })
    pages.set(changes, made)
    return made
  }
  return {
    session: Object.assign(
      Binding.compose(`${id}/session`, pageHosts, uses, (access) => page(access).session),
      preparable(`${id}/session`, { document: { id: documentId(id), prefix } }),
    ),
    editor: Object.assign(
      Binding.compose(`${id}/editor`, pageHosts, uses, (access) => page(access).editor),
      { [Binding.mountable]: true as const },
    ),
    [pageOf]: {
      id,
      prefix,
      recovery,
      resolve: (overrides: ReadonlyMap<object, unknown>) =>
        // Each fixture replaces a binding with one of the same type.
        page(
          Object.fromEntries(
            Object.entries(uses).map(([name, handle]) => [name, overrides.get(handle)]),
          ) as Binding.Resolved<typeof uses, PageHost>,
        ),
    },
  }
}

/**
 * For a script whose plan has no document. Using one anyway fails when it's bound. A command table
 * this script merely imports can still name them.
 */
const unbound = () => ({
  session: Binding.handle(absent),
  editor: Object.assign(Binding.handle(absent), { [Binding.mountable]: true as const }),
  [pageOf]: absent,
})

const bind =
  globalThis.__LAPEL_DOCUMENTS__ === false
    ? // The builder saw that nothing in this script resolves these.
      (unbound as unknown as typeof bindDocument)
    : bindDocument

/** Edit one field of a local record, with a copy of unsaved edits that outlives the page. */
export function document<F extends StorageFields, const K extends keyof F & string>(
  store: Store<F>,
  field: K,
  options: {
    /** Starts the localStorage key of each recovery copy. Changing it abandons older copies. */
    readonly recovery?: string
  } = {},
): StorageDocument<F[K]["Type"]> {
  // Planning reports a field the record doesn't have.
  const schema = (store[recordCodec].fields[field] ?? Schema.Never) as F[K]
  const shared = {
    content: schema,
    saved: schema,
    recoverable: Schema.Boolean,
  }
  const State = Schema.Union([
    Schema.TaggedStruct("Saved", shared),
    Schema.TaggedStruct("Unsaved", shared),
    Schema.TaggedStruct("Saving", shared),
    Schema.TaggedStruct("Failed", { ...shared, failure: StorageError }),
    Schema.TaggedStruct("Conflict", { ...shared, theirs: schema }),
  ]) as unknown as Schema.Codec<DocumentState<F[K]["Type"]>, unknown>
  return { State, ...bind(store, field, options.recovery) }
}
