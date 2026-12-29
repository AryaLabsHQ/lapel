import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import * as Browser from "@lapeljs/core/browser"
import { Highlighter, Notes, Page } from "./resources.ts"

export const Message = UiSchema.TaggedEnum({
  Typed: { code: Schema.String },
  Clicked: { command: Schema.Literals(["highlight", "export", "details", "wait", "die", "crash"]) },
  Showed: { result: Schema.String },
  Loaded: { exported: Schema.Int },
})

const Exporter = Browser.lazy("Exporter", () => import("./exporter.ts"))
const failed = (error: { readonly _tag: string }) => Message.Showed({ result: error._tag })

export const Commands = Page.commands(
  Message,
  {
    Load: {
      uses: { read: Notes.read },
      run: ({ read }) =>
        read().pipe(
          Effect.match({
            onSuccess: ({ exported }) =>
              Message.Loaded({ exported: exported._tag === "Present" ? exported.value : 0 }),
            onFailure: failed,
          }),
        ),
    },
    Highlight: {
      args: { code: Schema.String },
      uses: { highlight: Highlighter.highlight },
      run: ({ highlight }, { code }) =>
        highlight({ code }).pipe(
          Effect.match({
            onSuccess: (spans) =>
              Message.Showed({ result: spans.map(({ kind }) => kind).join(" ") || "plain" }),
            onFailure: failed,
          }),
        ),
    },
    Wait: {
      uses: { wait: Highlighter.wait, interruptions: Highlighter.interruptions },
      run: ({ wait, interruptions }) =>
        wait().pipe(
          Effect.timeoutOption("50 millis"),
          Effect.andThen(interruptions()),
          Effect.match({
            onSuccess: (count) => Message.Showed({ result: `interrupted ${count}` }),
            onFailure: failed,
          }),
        ),
    },
    Fail: {
      args: { how: Schema.Literals(["die", "crash"]) },
      uses: { fail: Highlighter.fail },
      run: ({ fail }, { how }) =>
        fail(how).pipe(
          Effect.match({
            onSuccess: () => Message.Showed({ result: "unexpected" }),
            onFailure: failed,
          }),
        ),
    },
    Export: {
      args: { code: Schema.String },
      uses: { save: Notes.write },
      run: ({ save }, { code }) =>
        Exporter.pipe(
          Effect.flatMap(({ exportNote }) => exportNote(code, save)),
          Effect.match({ onSuccess: (result) => Message.Showed({ result }), onFailure: failed }),
        ),
    },
  },
  {
    onDefect: () => Message.Showed({ result: "defect" }),
    services: { Highlighted: Highlighter.highlight },
  },
)
