import { Context, Effect, Schema } from "effect"
import * as Chrome from "../../src/chrome/index.ts"
import { legacyScript } from "../../src/chrome/script.ts"
import { Extension } from "../../src/index.ts"

const Page = legacyScript("Page", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
})

const Read = Page.action(
  "Read",
  { success: Schema.String },
  Effect.gen(function* () {
    return () => Effect.succeed("selection")
  }),
)

const shortcut = Chrome.Command(
  "read-selection",
  { description: "Read selection", shortcut: { default: "Ctrl+Shift+Y", mac: "Command+Shift+Y" } },
  Read,
)
Extension.make(
  "Reader",
  { name: "Reader", version: "1.0.0" },
  Effect.gen(function* () {
    yield* shortcut
  }),
)

const contract = { payload: Schema.NumberFromString, success: Schema.String, error: Schema.Number }
const Select = Page.action(
  "Select",
  contract,
  Effect.gen(function* () {
    return (index) => Effect.succeed(index.toFixed())
  }),
)

// @ts-expect-error Keyboard commands cannot provide an action payload.
Chrome.Command("select", { description: "Select section" }, Select)
// @ts-expect-error A shortcut requires a default key combination.
Chrome.Command("read", { description: "Read", shortcut: { mac: "Command+Shift+Y" } }, Read)

Page.action(
  "Wire",
  contract,
  // @ts-expect-error The handler receives the decoded number.
  Effect.succeed((index: string) => Effect.succeed(index)),
)
Page.action(
  "Result",
  contract,
  // @ts-expect-error The success schema requires a string.
  Effect.succeed(() => Effect.succeed(1)),
)
Page.action(
  "Failure",
  contract,
  // @ts-expect-error A failure must conform to the declared error schema.
  Effect.succeed(() => Effect.fail("missing")),
)
Page.action(
  "Undeclared",
  {},
  // @ts-expect-error Omitting the error schema rules out typed failures.
  Effect.succeed(() => Effect.fail("missing")),
)
class Selection extends Context.Service<Selection, string>()("Selection") {}
Page.action(
  "Unbound",
  contract,
  // @ts-expect-error An executing handler must have all its services provided.
  Effect.succeed(() => Effect.service(Selection)),
)

// @ts-expect-error A menu cannot supply an argument to the action.
Chrome.ContextMenu("select", { title: "Select", contexts: ["page"] }, Select)
// @ts-expect-error A context menu must have at least one supported context.
Chrome.ContextMenu("empty", { title: "Empty", contexts: [] }, Read)
