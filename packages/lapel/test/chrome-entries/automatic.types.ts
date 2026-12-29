import { Action } from "@lapeljs/core"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { resolve } from "../../src/binding.ts"
import { Reader } from "./automatic-reader.ts"
import { automatic } from "./resources.ts"

// @ts-expect-error Automatic actions require handlers.
Reader.implement(Effect.void)
Reader.implement({
  uses: {},
  // @ts-expect-error A handler is required for each action.
  run: () => Effect.succeed({ Current: () => Effect.succeed(true) }),
})
Reader.implement({
  uses: {},
  run: () =>
    // @ts-expect-error SetReading must return a boolean.
    Effect.succeed({
      Current: () => Effect.succeed(true),
      SetReading: () => Effect.void,
      Pause: () => Effect.void,
    }),
})
const props: Chrome.AutomaticContentScriptProps = automatic
const script = Chrome.ContentScript("Plain", props)
script.implement({
  uses: { document: Chrome.document },
  run: ({ document }) => Effect.sync(() => document.body.focus()),
})
script.implement({
  // @ts-expect-error Only a worker may target an automatic content script.
  uses: { set: Reader.SetReading },
  run: () => Effect.void,
})
// @ts-expect-error A popup cannot address arbitrary frames.
resolve({ set: Reader.SetReading }, "popup")
Effect.gen(function* () {
  const { set } = yield* resolve({ set: Reader.SetReading }, "worker")
  // @ts-expect-error Tab alone is ambiguous.
  set.at({ tabId: 1 })
  // @ts-expect-error Supply a document or a frame, never both.
  set.at({ tabId: 1, frameId: 0, documentId: "doc" })
  // @ts-expect-error The input is a schema-checked boolean.
  set.at({ tabId: 1, frameId: 0 })({ read: 42 })
})

const page = Chrome.ContentScript("Page", { ...automatic, world: "main" })
page.implement(Effect.sync(() => window.stop()))
page.implement({
  // @ts-expect-error The page's world takes no bindings.
  uses: {},
  run: () => Effect.void,
})
// @ts-expect-error Nothing provides an extension binding in the page's world.
page.implement(Effect.asVoid(Chrome.Clipboard.write))
// @ts-expect-error The page's world has no overlay or command table.
page.commands.toString()
// @ts-expect-error The page's world has no extension messaging.
Chrome.ContentScript("Actions", { ...automatic, world: "main", actions: { Read: Action.make() } })
// @ts-expect-error An overlay renders in the isolated world.
Chrome.Overlay("Overlay", { ...automatic, world: "main" })
