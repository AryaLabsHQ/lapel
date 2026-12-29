# Read and update worker state from a popup

Both `Browser.Popup` and `Chrome.Popup` expose `Panel.command` for a single page or worker action and `Panel.commands` for the command table. Use `Browser.Popup` from `@lapeljs/core/browser` when you only need commands. This keeps the worker query runtime out of the popup bundle.

For a popup that watches worker state, declare the panel with `Chrome.Popup` in the [resource module](../packages/lapel/test/panel/state-resources.ts).

```ts
import * as Chrome from "@lapeljs/core/chrome"

export const Panel = Chrome.Popup("Panel", { title: "Counter", entry: "./state-popup.ts" })
```

`Chrome.Popup` adds `Panel.query` for watched reads and `Panel.mutation` for writes that change what those reads return. Both use Effect UI's command services and query cache. A worker action must allow the popup in its `from` list.

## Map an action to a message

This entry fits alongside ordinary `{ uses, run }` entries in `Panel.commands`. The page action in this example takes no payload and returns a string.

```ts
Read: Panel.command(Page.Read, {
  onSuccess: (title) => M.Read({ title }),
  onFailure: () => M.Failed(),
})
```

Lapel infers a struct payload from the action. Call `Commands.Read.make()` for a void payload or pass the decoded struct to `.make(...)`. Both callbacks receive the original input as their second argument. The failure callback receives the declared error, a transport error or an action defect. An unexpected throw in the mapping goes to the command table's `onDefect`. Interruption delivers no message.

For a custom workflow, such as reading from two bindings or adapting a scalar payload, keep using `{ args, uses, run }`. A command may also supply an `args` schema for Effect UI logging that accepts the same decoded input as the action. For example, use `args: { code: Schema.Redacted(Schema.String) }` with a worker payload that encodes a redacted code for transport.

## Watch a read and reconcile a write

The [counter popup](../packages/lapel/test/panel/state-popup.ts) uses a worker that returns a number and accepts a write with an `amount`. The query name and command names share the panel's namespace. Declare queries when the panel module loads so the build includes the query runtime. A first call to `query` inside an event handler can fail because the page was built without it.

```ts
const Status = Panel.query("Status", Worker.Get, {
  redact: true,
  poll: { initial: 2000, max: 8000, healthy: (value) => value > 0 },
})

const Commands = Panel.commands(
  M,
  {
    Save: Panel.mutation(Worker.Set, {
      invalidates: [Status],
      onSuccess: (ok, args) => M.Result({ text: ok ? String(args.amount) : "rejected" }),
      onFailure: () => M.Result({ text: "Could not confirm the change" }),
    }),
  },
  { queries: [Status], onDefect: () => M.Result({ text: "Unexpected error" }) },
)
```

Declare `queries: { status: { query: Status, args: () => ({}) } }` on `Html.component`. For a parameterized read, return the decoded input from `args`. Return `undefined` to disable the watch. Effect UI shares reads with the same arguments. Use `$.run(Status.refresh())` for manual refresh.

Both `$.queries.status` in `update` and `h.queries.status` in the view expose an `AsyncResult`. Use `AsyncResult.value(status)` to display the last good value through a failure. Check for `Success` before enabling edits. With `redact: true`, the success value is wrapped in `Redacted` and the Effect UI message log hides its contents. Use `Redacted.value` where the UI needs to read it.

Only poll actions that are safe to repeat. Polling is opt-in. The interval starts after a read settles, doubles on a failure or an unhealthy result up to `max`, and resets to `initial` on recovery. Durations accept milliseconds or Effect duration strings. The optional `healthy` function receives the decoded worker result before redaction. If it throws, Lapel keeps the result and backs off as for an unhealthy read. Use a fresh argument object when opening a watch so separate mounts have independent polling histories.

The default `poll.offline` policy is `"continue"`. A visible popup can still reach its extension worker while the browser reports that the network is offline. Lapel schedules an explicit invalidation for the watched entry on the Effect clock. Hidden popups wait until visible. If the last watcher leaves, a pending deadline can mark the cache entry stale without calling the worker again. Closing the popup cancels its timers.

For worker actions that need an internet connection, set `poll: { initial: 2000, max: 8000, offline: "pause" }`. This uses Effect UI's native interval, which pauses while hidden or offline. Explicit refreshes and initial reads still run. Ordinary Effect UI queries retain their host's connectivity behavior.

## Keep the controls locked until reconciliation

Guard repeated input in `update`. The model can record a pending write synchronously, even if the user clicks again before the view renders.

```ts
Save: ($) =>
  $.model === "saving" || $.queries.status._tag !== "Success"
    ? $.model
    : $.set("saving").run(Commands.Save.make({ amount: 2 })),
Result: (_, { text }) => text,
```

Each issued mutation calls the worker once. Effect UI holds successful values with an identity patch while the write runs, dropping outstanding reads of those entries. A lost acknowledgement can mean the worker already applied the change. Lapel maps the failure to a message and refreshes the affected queries, just as it does on success. It never retries the write.

By default the message waits for the watched queries to settle, including a failed refresh. Setting `afterRefetch` to a finite duration limits that wait and lets the reads continue. Lapel rejects invalid or negative durations when declaring the command table. Use a separate guard if an early message would allow an unsafe second write. Closing the popup interrupts local work. The worker may still complete an action it already received.

## Inspect and test

`lapel inspect` shows the query as a popup command with its worker binding. During a live fetch the trace records the worker RPC. Only issued command services such as `Save` produce command start and end events.

In Story and HtmlScene, use `.loaded("status", Redacted.make(1))` to supply a result. Resolve the mutation with its mapped message and then use `.loaded` or `.loadFailed` to settle the refresh. For the actual bindings, use `BrowserTest.popup` with a worker fixture. The [tests](../packages/lapel/test/panel/state.test.ts) cover delayed replies, lost acknowledgements and polling under `TestClock`.
