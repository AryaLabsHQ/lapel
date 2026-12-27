import * as Browser from "@lapeljs/core/browser"
import { Effect, Redacted } from "effect"
import { Command } from "effect/ui"
import { HtmlFiles } from "effect/ui/html"
import { filename } from "./Clip.ts"
import { CopyAndSave, explain, shortcutHelp } from "./Copy.ts"
import { PanelMessage as M, Preview, restoreWarning } from "./PanelModel.ts"
import { LastClip, Page, Panel, Shortcut } from "./Resources.ts"

const failed = (error: Parameters<typeof explain>[0]) => M.Failed({ reason: explain(error) })

// A Story or Scene can settle these services without installing their production layer.
export const Commands = Panel.commands(
  M,
  {
    Restore: {
      uses: { read: LastClip.read, keys: Shortcut.shortcut },
      run: ({ read, keys }) =>
        Effect.gen(function* () {
          const shortcut = (yield* keys().pipe(Effect.orElseSucceed(() => undefined))) ?? ""
          return yield* read().pipe(
            Effect.match({
              onSuccess: (clip) =>
                M.Restored({
                  clip: Redacted.make(clip),
                  shortcut,
                  problem: null,
                }),
              onFailure: (error) =>
                M.Restored({
                  clip: null,
                  shortcut,
                  problem: error.reason === "Missing" ? null : restoreWarning,
                }),
            }),
          )
        }),
    },

    CopyPage: {
      uses: { read: Page.ReadPage, copy: CopyAndSave },
      run: ({ read, copy }) =>
        Effect.gen(function* () {
          const clip = yield* read()
          const preview = Redacted.make(clip)
          return yield* copy(clip).pipe(
            Effect.as(M.Copied({ clip: preview, saved: true })),
            Effect.catchTag("StorageError", () =>
              Effect.succeed(M.Copied({ clip: preview, saved: false })),
            ),
          )
        }).pipe(Effect.catch((error) => Effect.succeed(failed(error)))),
    },

    Recopy: {
      args: { clip: Preview },
      uses: { write: Browser.Clipboard.write },
      run: ({ write }, { clip }) =>
        write(Redacted.value(clip).markdown).pipe(
          Effect.match({ onSuccess: () => M.Recopied(), onFailure: failed }),
        ),
    },

    StartPicker: {
      uses: { start: Page.StartPicker, close: Browser.closePopup },
      run: ({ start, close }) =>
        start().pipe(
          Effect.andThen(() => close()),
          Effect.match({ onSuccess: () => M.StartedPicker(), onFailure: failed }),
        ),
    },

    OpenShortcuts: {
      uses: {
        open: Browser.whenSupported(Browser.Capability.openShortcuts, Browser.openShortcuts),
      },
      run: ({ open }) =>
        open
          ? open().pipe(Effect.match({ onSuccess: () => M.OpenedShortcuts(), onFailure: failed }))
          : Effect.succeed(M.ShowShortcutHelp()),
    },
  },
  {
    onDefect: (name) =>
      M.Failed({
        reason: {
          Restore: restoreWarning,
          CopyPage: "Couldn’t confirm the copy. Check your clipboard before trying again.",
          Recopy: "Couldn’t confirm the copy. Check your clipboard before trying again.",
          StartPicker: "Couldn’t confirm the picker started. Check the page before trying again.",
          OpenShortcuts: shortcutHelp,
        }[name],
      }),
  },
)

// No browser bindings. These are ordinary Effect UI Commands.
export const Expire = Command.make("Panel/Expire", { mode: "switch" }, () =>
  Effect.sleep("2 seconds").pipe(Effect.as(M.ExpiredConfirmation())),
)

export const Download = Command.make("Panel/Download", { args: { clip: Preview } }, ({ clip }) =>
  Effect.gen(function* () {
    const { title, markdown } = Redacted.value(clip)
    yield* HtmlFiles.download(
      new File([markdown], filename(title), { type: "text/markdown;charset=utf-8" }),
    )
    return M.Downloaded()
  }).pipe(
    Effect.catchDefect(() => Effect.succeed(M.Failed({ reason: "Couldn’t start the download." }))),
  ),
)
