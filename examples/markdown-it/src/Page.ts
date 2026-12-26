import { Clock, Effect } from "effect"
import { Action } from "lapel"
import * as Chrome from "lapel/chrome"
import type { Clip, ConversionError } from "./Clip.ts"
import { copyClip, explain, Page, readPage, startPicker } from "./Contracts.ts"
import { convert } from "./Markdown.ts"
import { notification, pick } from "./Overlay.ts"

const capture = (source: Parameters<typeof convert>[1]) =>
  Clock.currentTimeMillis.pipe(Effect.flatMap((now) => convert(document, source, now)))

export const ReadPage = readPage.implement(Effect.succeed(() => capture({ kind: "page" })))

const copyWithFeedback = Effect.gen(function* () {
  const copy = yield* copyClip
  const notify = yield* notification
  return (clip: Effect.Effect<Clip, ConversionError>) =>
    clip.pipe(
      Effect.tap(copy),
      Effect.matchEffect({
        onSuccess: () => notify("Copied as Markdown."),
        onFailure: (error) => notify(explain(error), true),
      }),
    )
})

export const CopyPage = Page.action(
  "CopyPage",
  {},
  Effect.gen(function* () {
    const read = yield* Action.local(ReadPage)
    const copy = yield* copyWithFeedback
    return () => copy(read())
  }),
)

export const CopySelection = Page.action(
  "CopySelection",
  {},
  Effect.gen(function* () {
    const copy = yield* copyWithFeedback
    return () => {
      const selection = document.getSelection()
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null
      return copy(capture({ kind: "selection", range }))
    }
  }),
)

export const StartPicker = startPicker.implement(
  Effect.gen(function* () {
    const mount = yield* Chrome.ContentUI("Picker")
    const copy = yield* copyWithFeedback
    return () =>
      mount((session) =>
        pick(session).pipe(
          Effect.flatMap((element) =>
            element ? copy(capture({ kind: "element", element })) : Effect.void,
          ),
          Effect.ensuring(Effect.sync(session.dismiss)),
          Effect.forkScoped({ startImmediately: true }),
          Effect.asVoid,
        ),
      )
  }),
)
