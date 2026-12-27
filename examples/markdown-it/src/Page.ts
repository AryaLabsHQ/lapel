import { Binding } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { Clock, Effect } from "effect"
import { type Clip, ConversionError } from "./Clip.ts"
import { CopyAndSave, explain } from "./Copy.ts"
import { convert } from "./Markdown.ts"
import { Notice, pick } from "./Overlay.ts"
import { Page } from "./Resources.ts"

function capture(doc: Document, source: Parameters<typeof convert>[1]) {
  return Clock.currentTimeMillis.pipe(Effect.flatMap((now) => convert(doc, source, now)))
}

function captureSelection(doc: Document) {
  return Effect.try({
    try: () => {
      const selection = doc.getSelection()
      return selection?.rangeCount ? selection.getRangeAt(0) : null
    },
    catch: () => new ConversionError({ reason: "Unreadable" }),
  }).pipe(Effect.flatMap((range) => capture(doc, { kind: "selection", range })))
}

const PublishClip = Binding.make("PublishClip", {
  uses: { copy: CopyAndSave, notify: Notice.start },
  run: ({ copy, notify }, read: Effect.Effect<Clip, ConversionError>) =>
    read.pipe(
      Effect.tap(copy),
      Effect.matchEffect({
        onSuccess: () => notify({ text: "Copied as Markdown.", urgent: false }),
        onFailure: (error) => notify({ text: explain(error), urgent: true }),
      }),
    ),
})

// This session belongs to the document. The popup only waits for ready().
const Picker = Browser.ContentUI("Picker", {
  uses: { doc: Browser.document, publish: PublishClip },
  run: ({ doc, publish }, session) =>
    Effect.gen(function* () {
      const element = yield* pick(session, doc)
      if (element) yield* publish(capture(doc, { kind: "element", element }))
    }),
})

export default Page.implement({
  ReadPage: {
    uses: { doc: Browser.document },
    run: ({ doc }) => capture(doc, { kind: "page" }),
  },
  CopyPage: {
    uses: { read: Page.ReadPage, publish: PublishClip },
    run: ({ read, publish }) => publish(read()),
  },
  CopySelection: {
    uses: { doc: Browser.document, publish: PublishClip },
    run: ({ doc, publish }) => publish(captureSelection(doc)),
  },
  StartPicker: {
    uses: { start: Picker.start },
    run: ({ start }) => start(),
  },
})
