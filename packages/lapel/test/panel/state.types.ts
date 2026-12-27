import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Redacted, Schema } from "effect"
import { Page } from "./resources.ts"
import { Commands, component, M, Status } from "./state-popup.ts"
import { Panel, Worker } from "./state-resources.ts"

Commands.Save.make({ amount: 1, label: "test" })
// @ts-expect-error Optional keys can be omitted but not set to undefined.
Commands.Save.make({ amount: 1, label: undefined })
// @ts-expect-error Amount uses the decoded type.
Commands.Save.make({ amount: "1" })
// @ts-expect-error Amount is required.
Commands.Save.make()
const onDefect = () => M.Result({ text: "failed" })
const Portable = Browser.Popup("Portable", { title: "Portable", entry: import.meta.url })
const portable = Portable.commands(
  M,
  {
    Read: Portable.command(Page.Read, {
      onSuccess: (text) => M.Result({ text }),
      onFailure: onDefect,
    }),
    Custom: { uses: {}, run: () => Effect.succeed(M.Save()) },
  },
  { onDefect },
)
portable.Read.make()
portable.Custom.make()
// @ts-expect-error Worker queries require Chrome.Popup.
Portable.query("Status", Worker.Get)
// @ts-expect-error Worker mutations require Chrome.Popup.
Portable.mutation(Worker.Set, { invalidates: [Status], onSuccess: onDefect, onFailure: onDefect })

const hints = Panel.commands(
  M,
  {
    Read: Panel.command(Worker.Get, {
      onSuccess: (value) => M.Result({ text: value.toFixed() }),
      onFailure: onDefect,
    }),
    Set: Panel.command(Worker.Set, { onSuccess: () => M.Save(), onFailure: onDefect }),
  },
  { onDefect },
)
hints.Read.make()
hints.Set.make({ amount: 1 })
Panel.command(Worker.Set, {
  // @ts-expect-error Explicit args must describe the worker's input.
  args: { amount: Schema.String },
  onSuccess: onDefect,
  onFailure: onDefect,
})
// @ts-expect-error The worker returns a number.
Panel.command(Worker.Get, { onSuccess: (n: string) => M.Result({ text: n }), onFailure: onDefect })
Panel.commands(
  M,
  {
    // @ts-expect-error Success must return a message declared by this panel.
    Read: Panel.command(Worker.Get, { onSuccess: () => ({ _tag: "Wrong" }), onFailure: onDefect }),
  },
  { onDefect },
)
const empty = Panel.commands(
  M,
  { Save: Panel.command(Worker.Set, { onSuccess: onDefect, onFailure: onDefect }) },
  { onDefect },
)
// @ts-expect-error A component with queries needs their services too.
Panel.implement({ component, commands: empty })
const Other = Chrome.Popup("Other", { title: "Other", entry: import.meta.url })
// @ts-expect-error Queries belong to their own panel.
Other.commands(M, {}, { onDefect, queries: [Status] })
const credentials = Chrome.Worker("Credentials", {
  entry: import.meta.url,
  actions: {
    Pair: Action.make({
      from: [Panel],
      payload: Schema.Struct({ code: Schema.RedactedFromValue(Schema.String) }),
    }),
  },
})
const commands = Panel.commands(
  M,
  {
    Pair: Panel.mutation(credentials.Pair, {
      args: { code: Schema.Redacted(Schema.String) },
      invalidates: [Status],
      onSuccess: onDefect,
      onFailure: onDefect,
    }),
  },
  { onDefect, queries: [Status] },
)
commands.Pair.make({ code: Redacted.make("4321") })
// @ts-expect-error Plain text would expose the code.
commands.Pair.make({ code: "4321" })
const OtherStatus = Panel.query("OtherStatus", Worker.Get)
Panel.commands(M, {}, { onDefect, queries: [Status, OtherStatus] })
const Specific = Panel.query("Specific", Worker.Set)
Specific.get({ amount: 2 })
// @ts-expect-error Query keys use decoded worker inputs.
Specific.get({ amount: "2" })
