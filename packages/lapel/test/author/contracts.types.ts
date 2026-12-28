import { Effect, Schema } from "effect"
import { resolve } from "../../src/binding.ts"
import * as Chrome from "../../src/chrome/index.ts"
import { Action, Binding } from "../../src/index.ts"

const Page = Chrome.ContentScript("Page", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
  actions: {
    Read: Action.make({
      payload: Schema.NumberFromString,
      success: Schema.String,
      error: Schema.Number,
    }),
    Show: Action.make({}),
  },
} satisfies Chrome.ContentScriptProps)

// @ts-expect-error Public content declarations require their action table.
Chrome.ContentScript("NoActions", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
})
// @ts-expect-error Only Page.implement may supply handlers.
void Page.Read.implement
// @ts-expect-error Public content UI declarations include uses and run.
Chrome.ContentUI("Legacy")
// @ts-expect-error The popup receives page references in uses.
void Chrome.client
// @ts-expect-error A shortcut handle belongs to a declared command.
void Chrome.shortcut

const title = Binding.make("Title", {
  uses: { doc: Chrome.document },
  run: ({ doc }, count: number) => Effect.succeed(doc.title.repeat(count)),
})
const show = { uses: {}, run: () => Effect.void }

Page.implement({
  Read: { uses: { title }, run: ({ title }, input) => title(input) },
  Show: {
    uses: { read: Page.Read },
    run: ({ read }) => {
      const local: Effect.Effect<string, number> = read(42)
      // @ts-expect-error The decoded number is required.
      read("42")
      return Effect.ignore(local)
    },
  },
})

Effect.gen(function* () {
  const { read } = yield* resolve({ read: Page.Read }, "popup")
  const result: Effect.Effect<string, number | Chrome.TransportError | Chrome.ActionDefect> =
    read(42)
  // @ts-expect-error Popup callers must handle transport failures and unexpected defects.
  const local: Effect.Effect<string, number> = result
  return local
})

// @ts-expect-error A nested document handle is still content-only.
resolve({ title }, "popup")
// @ts-expect-error A command cannot supply an action payload.
Chrome.Command("read", { description: "Read" }, Page.Read)
// @ts-expect-error An implementation table is exhaustive.
Page.implement({ Show: show })
Page.implement({
  Read: { uses: {}, run: () => Effect.succeed("ok") },
  Show: show,
  // @ts-expect-error Undeclared actions cannot have handlers.
  Extra: show,
})
Page.implement({
  // @ts-expect-error Read declares string success.
  Read: { uses: {}, run: () => Effect.succeed(4) },
  // @ts-expect-error Show declares no typed failures.
  Show: { uses: {}, run: () => Effect.fail(4) },
})
Page.implement({
  // @ts-expect-error A content action cannot close a popup.
  Read: { uses: { close: Chrome.closePopup }, run: () => Effect.succeed("ok") },
  Show: show,
})
