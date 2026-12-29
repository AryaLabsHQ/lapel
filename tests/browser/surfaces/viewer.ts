import { Effect, Schema, Stream } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Expansion, Settings, Viewer } from "./resources.ts"

const Message = UiSchema.TaggedEnum({
  Sized: { showSizes: Schema.Boolean },
  Expanded: {},
  Saved: {},
  Failed: {},
  Broke: {},
})

const commands = Viewer.commands(
  Message,
  {
    Save: {
      uses: { write: Expansion.write },
      args: { key: Schema.String },
      run: ({ write }, { key }) =>
        write(key, { open: true, savedAt: 1 }).pipe(
          Effect.match({ onSuccess: () => Message.Saved(), onFailure: () => Message.Failed() }),
        ),
    },
  },
  {
    onDefect: () => Message.Failed(),
    subscriptions: {
      FollowSettings: {
        uses: { changes: Settings.changes },
        stream: ({ changes }) =>
          changes.pipe(
            Stream.flatMap(({ showSizes }) =>
              showSizes
                ? Stream.succeed(
                    Message.Sized({
                      showSizes: showSizes._tag === "Present" && showSizes.value,
                    }),
                  )
                : Stream.empty,
            ),
          ),
      },
    },
  },
)

const App = Html.component({
  name: "Viewer",
  props: Schema.Struct({ text: Schema.String, open: Schema.Boolean, showSizes: Schema.Boolean }),
  model: Schema.Struct({
    open: Schema.Boolean,
    showSizes: Schema.Boolean,
    status: Schema.String,
    broken: Schema.Boolean,
  }),
  message: Message,
}).make({
  init: ($) =>
    $.set({
      open: $.props.open,
      showSizes: $.props.showSizes,
      status: "ready",
      broken: false,
    }),
  update: {
    Sized: ($, { showSizes }) => $.evolve({ showSizes }),
    Expanded: ($) => $.evolve({ open: true }).run(commands.Save.make({ key: location.href })),
    Saved: ($) => $.evolve({ status: "saved" }),
    Failed: ($) => $.evolve({ status: "failed" }),
    Broke: ($) => $.evolve({ broken: true }),
  },
  view: (h, model) => {
    if (model.broken) throw new Error("Broken view")
    return h.main.children(
      h.pre.id("json").children(h.props.text),
      h.button.id("open").on("click", Message.Expanded()).children("Open"),
      h.button.id("break").on("click", Message.Broke()).children("Break"),
      h.output
        .id("state")
        .children(
          `${model.open ? "open" : "closed"} ${model.showSizes ? "sizes" : "plain"} ${model.status}`,
        ),
    )
  },
  subscriptions: () => [commands.FollowSettings],
})

export default Viewer.implement({
  uses: { settings: Settings.read, expansion: Expansion.read },
  commands,
  mount: { type: "shadow", host: "json-viewer", root: "viewer", mode: "open", placement: "page" },
  prepare: ({ settings, expansion }) =>
    Effect.gen(function* () {
      if (!/json/.test(document.contentType)) return null
      const text = document.querySelector("body > pre")?.textContent
      if (!text) return null
      const { showSizes } = yield* settings()
      const saved = yield* expansion(location.href)
      return {
        text,
        open: saved._tag === "Present" && saved.value.open,
        showSizes: showSizes._tag === "Present" && showSizes.value,
      }
    }).pipe(Effect.catch(() => Effect.succeed(null))),
  component: App,
})
