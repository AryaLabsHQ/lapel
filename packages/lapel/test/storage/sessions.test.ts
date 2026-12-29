import { afterEach, expect, test } from "bun:test"
import * as Browser from "@lapeljs/core/browser"
import { Effect, Schema } from "effect"
import { Bindings, discover, type Host, resolve, resolveUses } from "../../src/binding.ts"
import { Extension } from "../../src/index.ts"
import { plan } from "../../src/plan.ts"

const { document, preferences, record } = Browser.Storage
const Saved = record("Saved", {
  area: "local",
  fields: { note: Schema.String, noteBook: Schema.String },
})
const Synced = record("Synced", { area: "sync", fields: { theme: Schema.String } })
const Note = document(Saved, "note")
const Theme = preferences(Synced, { defaults: { theme: "system" } })

const build = (roots: Extension.Definition["roots"]) =>
  plan(Extension.make("Reader", { name: "Reader", version: "1" }, roots))
/** One command of a page, script or worker that uses these bindings. */
const command = (host: Host, uses: Parameters<typeof resolveUses>[0], name = "Edit") =>
  discover(name, host, resolveUses(uses, host))
const refused = (roots: Extension.Definition["roots"]) =>
  Effect.runPromise(Effect.flip(build(roots)))

test("a document and preferences are charged as their record's own storage", async () => {
  const graph = await Effect.runPromise(
    build(
      Effect.all([
        command("newtab", { session: Note.session, editor: Note.editor }, "Page"),
        command("content", { theme: Theme.session }, "Reader"),
        command("worker", { theme: Theme.read }, "Badge"),
      ]),
    ),
  )
  expect(graph.manifest.permissions).toEqual(["storage"])
  const users = new Set(graph.permissions.storage?.map((reason) => reason.split(" → ")[0]))
  expect([...users].sort()).toEqual([
    "StorageRecord/Saved/note/editor",
    "StorageRecord/Saved/note/session",
    "StorageRecord/Synced/preferences",
    "StorageRecord/Synced/preferences/read",
  ])
})

test("a document and two uses of it are one resource beside another document", async () => {
  const Other = document(Saved, "noteBook")
  const graph = await Effect.runPromise(
    build(
      Effect.all([
        command("newtab", { note: Note.session, other: Other.session }, "Page"),
        command("popup", { note: Note.session }, "Popup"),
      ]),
    ),
  )
  expect(graph.resources.filter(({ type }) => type === "Browser.Storage.document")).toHaveLength(2)
})

test("a document that can't keep its promise fails planning", async () => {
  const cases = [
    [document(Synced, "theme"), "Use a local record"],
    [document(Saved, "missing" as "note"), "the record has no such field"],
    [document(Saved, "note", { recovery: "" }), "recovery can't be empty"],
  ] as const
  for (const [{ session }, reason] of cases) {
    const error = await refused(command("newtab", { session }))
    expect(error.message).toContain(reason)
    expect(error.details).toMatchObject({ code: "LAPEL_STORAGE_DOCUMENT" })
  }
})

test("documents whose copies would mix are rejected in either order", async () => {
  const short = document(Saved, "note", { recovery: "draft:" }).session
  const long = document(Saved, "noteBook", { recovery: "draft:book:" }).session
  for (const uses of [
    { short, long },
    { long, short },
  ])
    expect((await refused(command("newtab", uses))).details).toMatchObject({
      code: "LAPEL_STORAGE_DOCUMENT",
    })
})

test("each session is refused where it can't work", async () => {
  for (const host of ["content", "worker"] as const)
    expect((await refused(command(host, { session: Note.session }))).message).toContain(host)
  expect((await refused(command("worker", { session: Theme.session }))).message).toContain("worker")
})

const original = Object.getOwnPropertyDescriptor(globalThis, "chrome")
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "chrome", original)
  else Reflect.deleteProperty(globalThis, "chrome")
})

// Texts captured from Chromium 161, except the hourly rate, older constants and Firefox, which come
// from their sources.
const refusals: readonly (readonly [string, NonNullable<Browser.StorageError["limit"]> | null])[] =
  [
    ["Resource::kQuotaBytes quota exceeded", "Space"],
    ["QUOTA_BYTES quota exceeded", "Space"],
    ["QuotaExceededError: storage.local API call exceeded its quota limitations.", "Space"],
    ["Resource::kQuotaBytesPerItem quota exceeded", "ItemSize"],
    ["QUOTA_BYTES_PER_ITEM quota exceeded", "ItemSize"],
    ["Resource::kMaxItems quota exceeded", "ItemCount"],
    ["MAX_ITEMS quota exceeded", "ItemCount"],
    ["This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.", "WriteRate"],
    ["This request exceeds the MAX_WRITE_OPERATIONS_PER_HOUR quota.", "WriteRate"],
    ["QuotaExceededError: storage.sync API call exceeded its quota limitations.", null],
    ["Private data QUOTA_BYTES", null],
    ["", null],
  ]
test.each(refusals)("a write refused with %p reports the limit %p", async (message, limit) => {
  const refuse = () => Promise.reject(new Error(message))
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { storage: { sync: { set: refuse, remove: refuse } } },
  })
  const { write, remove } = Effect.runSync(
    Effect.provideService(
      resolve({ write: Synced.write, remove: Synced.remove }, "popup"),
      Bindings,
      {
        mode: "live",
        host: "popup",
        allowed: new Set(["StorageRecord/Synced/write", "StorageRecord/Synced/remove"]),
      },
    ),
  )
  for (const attempt of [write({ theme: "dark" }), remove(["theme"])]) {
    const error = await Effect.runPromise(Effect.flip(attempt))
    const { reason, limit: found = null } = error
    expect({ reason, limit: found }).toEqual({ reason: "WriteFailed", limit })
    // The browser's own text may hold user data.
    if (message) expect(JSON.stringify(error)).not.toContain(message)
  }
})
