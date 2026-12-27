import { Option, Redacted, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Panel, Worker } from "./state-resources.ts"

export const Status = Panel.query("Status", Worker.Get, {
  redact: true,
  poll: { initial: 2000, max: 8000, healthy: (value) => value > 0 },
})
export const M = UiSchema.TaggedEnum({ Save: {}, Refresh: {}, Result: { text: Schema.String } })
export const Commands = Panel.commands(
  M,
  {
    Save: Panel.mutation(Worker.Set, {
      invalidates: [Status],
      onSuccess: (ok, args) => M.Result({ text: ok ? String(args.amount) : "rejected" }),
      onFailure: (error) => M.Result({ text: typeof error === "string" ? error : error._tag }),
    }),
  },
  { queries: [Status], onDefect: () => M.Result({ text: "defect" }) },
)

export const component = Html.component({
  name: "Counter",
  message: M,
  model: Schema.String,
  queries: { status: { query: Status, args: () => ({}) } },
}).make({
  init: () => "ready",
  update: {
    Refresh: ($) => $.run(Status.refresh()),
    Save: ($) =>
      $.model === "saving" || $.queries.status._tag !== "Success"
        ? $.model
        : $.set("saving").run(Commands.Save.make({ amount: 2 })),
    Result: (_, { text }) => text,
  },
  view: (h) => {
    const status = h.queries.status
    const value = Option.map(AsyncResult.value(status), Redacted.value)
    return h.div(
      h.p(`${status._tag} ${Option.getOrElse(value, () => "-")}`),
      h.button.on("click", M.Save()).children("Save"),
      h.button.on("click", M.Refresh()).children("Refresh"),
    )
  },
})

export default Panel.implement({ component, commands: Commands })
