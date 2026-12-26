import { Effect } from "effect"
import * as Chrome from "lapel/chrome"
import { type Clip, type ConversionError, filename } from "../Clip.ts"
import { command, copyClip, explain, lastClip, readPage, startPicker } from "../Contracts.ts"
import type { State } from "./view.ts"

function download(clip: Clip) {
  const link = document.createElement("a")
  link.download = filename(clip.title)
  const url = URL.createObjectURL(
    new Blob([clip.markdown], { type: "text/markdown;charset=utf-8" }),
  )
  try {
    link.href = url
    link.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}

type Failure =
  | Chrome.ClipboardError
  | Chrome.TransportError
  | Chrome.ActionDefect
  | ConversionError
  | Chrome.PopupError

function failure(error: Failure) {
  switch (error._tag) {
    case "ClipboardError":
    case "ConversionError":
      return explain(error)
    case "TransportError":
      return "Can’t reach this tab. Open a regular web page and try again."
    case "ActionDefect":
      return "Couldn’t read this page."
    case "PopupError":
      return "Open chrome://extensions/shortcuts to configure your shortcut."
  }
}

export const Panel = Chrome.Popup(
  "Panel",
  { entry: import.meta.url, title: "Markdown It" },
  Effect.gen(function* () {
    const read = yield* Chrome.client(readPage)
    const pick = yield* Chrome.client(startPicker)
    const close = yield* Chrome.closePopup
    const shortcut = yield* Chrome.shortcut
    const shortcuts = yield* Chrome.openShortcuts
    const load = yield* lastClip.read
    const copy = yield* copyClip
    const recopy = yield* Chrome.Clipboard.write

    return (root) =>
      Effect.gen(function* () {
        const { mount } = yield* Effect.promise(() => import("./view.ts"))
        const scope = yield* Effect.scope
        let state: State = { busy: "load", clip: null, feedback: null, shortcut: "" }
        const update = (patch: Partial<State>) => {
          state = { ...state, ...patch }
          view.render(state)
        }

        const copied = (clip: Clip) => ({
          clip,
          feedback: { kind: "success", message: "Copied as Markdown." } as const,
        })

        function run(busy: State["busy"], task: Effect.Effect<Partial<State>, Failure>) {
          if (state.busy) return
          update({ busy, feedback: null })
          const work = Effect.gen(function* () {
            const result = yield* task.pipe(
              Effect.catch((error) =>
                Effect.succeed({ feedback: { kind: "error" as const, message: failure(error) } }),
              ),
            )
            update({ ...result, busy: null })
            const transient = result.feedback
            if (transient?.kind === "success") {
              yield* Effect.sleep("2 seconds")
              if (state.feedback === transient) update({ feedback: null })
            }
          })
          Effect.runFork(work.pipe(Effect.forkIn(scope, { startImmediately: true })))
        }

        const convert = Effect.gen(function* () {
          const clip = yield* read()
          return yield* copy(clip).pipe(
            Effect.as(copied(clip)),
            Effect.catchTag("StorageError", (error) =>
              Effect.succeed({
                clip,
                feedback: { kind: "warning" as const, message: explain(error) },
              }),
            ),
          )
        })

        const view = mount(root, {
          convert: () => run("convert", convert),
          pick: () => run("pick", pick().pipe(Effect.andThen(close), Effect.as({}))),
          recopy: () => {
            const { clip } = state
            if (clip) run("recopy", recopy(clip.markdown).pipe(Effect.as(copied(clip))))
          },
          download: () => {
            if (!state.clip || state.busy) return
            try {
              download(state.clip)
            } catch {
              update({ feedback: { kind: "error", message: "Couldn’t start the download." } })
            }
          },
          shortcuts: () => run(null, shortcuts().pipe(Effect.as({}))),
        })
        yield* Effect.addFinalizer(() => Effect.sync(view.dispose))
        view.render(state)
        const keys = yield* shortcut(command).pipe(Effect.orElseSucceed(() => undefined))
        const saved = yield* load().pipe(
          Effect.match({
            onSuccess: (clip) => ({ clip, feedback: null }),
            onFailure: (error) => ({
              clip: null,
              feedback:
                error.reason === "Missing"
                  ? null
                  : {
                      kind: "warning" as const,
                      message: "Couldn’t load the last clip. Copy a new one to replace it.",
                    },
            }),
          }),
        )
        update({ ...saved, busy: null, shortcut: keys ?? "" })
      })
  }),
)
