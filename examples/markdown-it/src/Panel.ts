import "@ui-sdk/web/button"
import { Redacted } from "effect"
import { Html } from "effect/ui/html"
import type { Clip } from "./Clip.ts"
import { Commands as C, Download, Expire } from "./PanelCommands.ts"
import { PanelMessage as M, PanelModel, restoreWarning } from "./PanelModel.ts"
import { LastClip, Panel } from "./Resources.ts"

const begin = { busy: true, copied: false, problem: null, showShortcutHelp: false } as const

export const PanelView = Html.component({
  name: "MarkdownItPanel",
  model: PanelModel,
  message: M,
}).make({
  init: ($) =>
    $.set({
      ...begin,
      clip: null,
      shortcut: "",
      unsaved: false,
    }).run(C.Restore.make()),

  update: {
    Restored: ($, { clip, shortcut, problem }) =>
      $.evolve({ busy: false, clip, shortcut, problem }),

    ClickedCopy: ($) => ($.model.busy ? $.model : $.evolve(begin).run(C.CopyPage.make())),
    ClickedPick: ($) => ($.model.busy ? $.model : $.evolve(begin).run(C.StartPicker.make())),
    ClickedShortcuts: ($) => ($.model.busy ? $.model : $.evolve(begin).run(C.OpenShortcuts.make())),
    ClickedRecopy: ($) =>
      $.model.busy || !$.model.clip
        ? $.model
        : $.evolve(begin).run(C.Recopy.make({ clip: $.model.clip })),
    ClickedDownload: ($) =>
      $.model.busy || !$.model.clip
        ? $.model
        : $.evolve(begin).run(Download.make({ clip: $.model.clip })),

    Copied: ($, { clip, saved }) =>
      saved
        ? $.evolve({ clip, busy: false, copied: true, unsaved: false }).run(Expire.make())
        : $.evolve({ clip, busy: false, copied: false, unsaved: true }),
    Recopied: ($) => $.evolve({ busy: false, copied: true }).run(Expire.make()),
    ExpiredConfirmation: ($) => $.evolve({ copied: false }),
    StartedPicker: ($) => $.evolve({ busy: false }),
    Downloaded: ($) => $.evolve({ busy: false }),
    OpenedShortcuts: ($) => $.evolve({ busy: false }),
    ShowShortcutHelp: ($) => $.evolve({ busy: false, showShortcutHelp: true }),
    Failed: ($, { reason }) => $.evolve({ busy: false, copied: false, problem: reason }),
  },

  view: (h, model) => {
    const clip = model.clip && Redacted.value(model.clip)
    const title = clip?.title || "Untitled page"
    const [kind, message] = feedback(h, model)
    const shortcut = model.shortcut
    const control = (id: string) =>
      Button(h).id(id).attr("focusable-when-disabled", "").disabled(model.busy)
    const button = (action: typeof M.Type) =>
      h.button.attr("aria-disabled", model.busy ? "true" : undefined).on("click", action)
    const icon = (d: string) =>
      h.svg.attrs({ viewBox: "0 0 20 20", "aria-hidden": "true" }).children(h.path.attr("d", d))

    return h.main(
      h.header.class("masthead").children(
        h.h1(
          h.svg
            .attrs({ width: "32", height: "26", viewBox: "0 0 32 26", "aria-hidden": "true" })
            .children(
              h.path.attrs({
                fill: "currentColor",
                d: "M1 22V4h5l5 8 5-8h5v18h-5V12l-5 7-5-7v10zM25 4h4v12h3l-5 6-5-6h3z",
              }),
            ),
          "Markdown It",
        ),
        control("shortcuts").children(
          button(M.ClickedShortcuts())
            .attrs({
              title: "Configure shortcut",
              "aria-label": `Configure shortcut ${shortcut}`.trim(),
            })
            .children(
              h.kbd(shortcut || "Configure shortcut"),
              icon("M3 17l1-4L14 3a2.1 2.1 0 0 1 3 3L7 16zM12 5l3 3"),
            ),
        ),
      ),
      h.div
        .class("actions")
        .children(
          control("convert").children(
            button(M.ClickedCopy()).children(
              icon(
                "M11 2H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-6-6v6h6M7 11h6M7 14h4",
              ),
              "Copy page",
            ),
          ),
          control("pick").children(
            button(M.ClickedPick()).children(
              icon("M3 7V3h4M13 3h4v4M3 13v4h4M8 8l3 10 2-5 5-2zM13 13l5 5"),
              "Pick element",
            ),
          ),
        ),
      h.p
        .class("feedback")
        .attrs({
          role: kind === "error" || kind === "warning" ? "alert" : "status",
          "aria-atomic": "true",
          "data-kind": kind,
        })
        .children(message),
      clip
        ? h.section
            .class("clip")
            .attr("aria-label", "Last clip")
            .children(
              h.h2.attrs({ dir: "auto", title }).children(title),
              h.lazy(source, clip),
              h.pre
                .key(String(clip.capturedAt))
                .attrs({ tabindex: "0", role: "region", "aria-label": "Markdown preview" })
                .children(clip.markdown),
              h.footer(
                h.lazy(counts, clip),
                h.div
                  .class("tools")
                  .children(
                    control("recopy").children(
                      button(M.ClickedRecopy()).children(
                        h.svg
                          .attrs({ viewBox: "0 0 20 20", "aria-hidden": "true" })
                          .children(
                            h.rect.attrs({ x: "7", y: "7", width: "10", height: "11", rx: "2" }),
                            h.path.attr("d", "M4 13a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2"),
                          ),
                        "Copy again",
                      ),
                    ),
                    control("download").children(
                      button(M.ClickedDownload()).children(
                        icon("M10 2v10m-4-4 4 4 4-4M3 13v4h14v-4"),
                        "Download",
                      ),
                    ),
                  ),
              ),
            )
        : !h.isRunning(C.Restore) && h.lazy(emptyState),
    )
  },
})

const Button = Html.customElement({ tag: "ui-button" })

function emptyState(h: Html.H<typeof M.Type>) {
  return h.section
    .class("empty")
    .children(
      h.svg
        .attrs({ viewBox: "0 0 80 76", width: "80", height: "76", "aria-hidden": "true" })
        .children(
          h.g
            .attr("transform", "rotate(-10 40 38)")
            .children(
              h.rect.attrs({ x: "14", y: "8", width: "45", height: "56", rx: "4" }),
              h.path.attr("d", "M22 19h29M22 27h14"),
            ),
          h.g
            .attr("transform", "rotate(6 40 38)")
            .children(
              h.rect.attrs({ x: "21", y: "11", width: "45", height: "56", rx: "4" }),
              h.path.attr(
                "d",
                "M34 22l-2 13m8-13-2 13m-8-9h12m-13 5h12M30 44h27m-27 7h27m-27 7h16",
              ),
            ),
        ),
      h.h2("Nothing clipped yet"),
      h.p("Copy a page or pick an element to see its Markdown here."),
    )
}

function feedback(h: Html.H<typeof M.Type>, model: typeof PanelModel.Type) {
  if (model.busy) {
    if (h.isRunning(C.Restore)) return ["busy", "Loading the last clip…"] as const
    if (h.isRunning(C.StartPicker)) return ["busy", "Opening the element picker…"] as const
    if (h.isRunning(C.CopyPage)) return ["busy", "Copying the page…"] as const
    if (h.isRunning(C.Recopy)) return ["busy", "Copying Markdown…"] as const
    if (h.isRunning(C.OpenShortcuts)) return ["busy", "Opening shortcuts…"] as const
    if (h.isRunning(Download)) return ["busy", "Starting the download…"] as const
    return ["busy", "Working…"] as const
  }
  if (model.problem)
    return [model.problem === restoreWarning ? "warning" : "error", model.problem] as const
  if (model.copied) return ["success", "Copied as Markdown."] as const
  const help = "In Safari, open Settings → Extensions → Markdown It to edit the shortcut."
  if (model.unsaved) {
    const warning = "Copied, but couldn’t save the preview."
    return ["warning", model.showShortcutHelp ? `${warning} ${help}` : warning] as const
  }
  if (model.showShortcutHelp) return ["hint", help] as const
  return ["hint", "Right-click selected text to copy it as Markdown."] as const
}

function source(h: Html.H<typeof M.Type>, { url, capturedAt }: Clip) {
  const captured = new Date(capturedAt)
  let host: string
  try {
    host = new URL(url).host || url
  } catch {
    host = url
  }
  return h.div
    .class("source")
    .children(
      h.bdi.attr("title", url).children(host),
      h.time
        .attr("datetime", captured.toISOString())
        .children(captured.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })),
    )
}

function counts(h: Html.H<typeof M.Type>, { markdown }: Clip) {
  const characters = markdown.length
  let words = 0
  const word = /\S+/g
  while (word.test(markdown)) words++
  const tokens = Math.ceil(characters / 4)
  const count = (n: number, label: string) => `${n.toLocaleString()} ${label}${n === 1 ? "" : "s"}`
  return h.span
    .class("counts")
    .attr("title", "Token estimate based on four characters per token")
    .children(`${count(words, "word")} · ${count(characters, "char")} · ≈${count(tokens, "token")}`)
}

export default Panel.implement({
  component: PanelView,
  commands: C,
  prepare: [LastClip.read],
})
