/** A JSON viewer overlay in the shape of JSON Lens, for the overlay fixture tests. */
import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema, Stream } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

export const Viewer = Chrome.Overlay("Viewer", {
  entry: "./viewer.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_idle",
})
const text = { from: [Viewer], payload: Schema.String, success: Schema.String }
export const Background = Chrome.Worker("Background", {
  entry: "./worker.ts",
  actions: { Load: Action.make(text), Save: Action.make(text) },
})

export const SettingsStore = Browser.Storage.record("Settings", {
  area: "sync",
  fields: { showSizes: Schema.Boolean },
})
export const ExpansionStore = Browser.Storage.collection("Expansion", {
  area: "local",
  prefix: "expansion:",
  schema: Schema.Array(Schema.String),
})

export const Message = UiSchema.TaggedEnum({
  Expanded: {},
  Saved: { status: Schema.String },
  Reported: { status: Schema.String },
  ChangedSizes: { showSizes: Schema.Boolean },
  ChangedExpansion: { expanded: Schema.Array(Schema.String) },
  ClickedSave: {},
  ClickedExpand: {},
})

export const commands = Viewer.commands(
  Message,
  {
    Store: {
      uses: { write: ExpansionStore.write },
      args: { key: Schema.String, expanded: Schema.Array(Schema.String) },
      run: ({ write }, { key, expanded }) =>
        write(key, expanded).pipe(
          Effect.match({
            onSuccess: () => Message.Saved({ status: "stored" }),
            onFailure: (error) => Message.Saved({ status: error.reason }),
          }),
        ),
    },
    Report: {
      uses: { save: Background.Save },
      args: { text: Schema.String },
      run: ({ save }, { text }) =>
        save(text).pipe(
          Effect.match({
            onSuccess: (status) => Message.Reported({ status }),
            onFailure: (error) => Message.Reported({ status: error._tag }),
          }),
        ),
    },
  },
  {
    onDefect: () => Message.Saved({ status: "defect" }),
    subscriptions: {
      Settings: {
        uses: { changes: SettingsStore.changes },
        stream: ({ changes }) =>
          changes.pipe(
            Stream.map((stored) =>
              Message.ChangedSizes({
                showSizes: stored.showSizes?._tag === "Present" ? stored.showSizes.value : false,
              }),
            ),
          ),
      },
      Expansions: {
        uses: { changes: ExpansionStore.changes },
        stream: ({ changes }) =>
          changes.pipe(
            Stream.map((found) =>
              Message.ChangedExpansion({
                expanded: [...found.values()].flatMap((entry) =>
                  entry._tag === "Present" ? entry.value : [],
                ),
              }),
            ),
          ),
      },
    },
  },
)

export const Props = Schema.Struct({
  title: Schema.String,
  showSizes: Schema.Boolean,
  expanded: Schema.Array(Schema.String),
})

export const ViewerApp = Html.component({
  name: "ViewerApp",
  props: Props,
  model: Schema.Struct({
    showSizes: Schema.Boolean,
    expanded: Schema.Array(Schema.String),
    status: Schema.String,
  }),
  message: Message,
}).make({
  init: ($) => ({
    showSizes: $.props.showSizes,
    expanded: $.props.expanded,
    status: "ready",
  }),
  update: {
    ClickedExpand: ($) => {
      const expanded = [...$.model.expanded, "root"]
      return $.evolve({ expanded }).run(commands.Store.make({ key: $.props.title, expanded }))
    },
    ClickedSave: ($) => $.run(commands.Report.make({ text: $.props.title })),
    Expanded: ($) => $.model,
    Saved: ($, { status }) => $.evolve({ status }),
    Reported: ($, { status }) => $.evolve({ status }),
    ChangedSizes: ($, { showSizes }) => $.evolve({ showSizes }),
    ChangedExpansion: ($, { expanded }) => $.evolve({ expanded }),
  },
  view: (h, model) =>
    h.main.children(
      h.button.on("click", Message.ClickedExpand()).children("Expand"),
      h.button.on("click", Message.ClickedSave()).children("Save"),
      h.p(model.showSizes ? "sizes shown" : "sizes hidden"),
      h.output(model.status),
    ),
  subscriptions: () => [commands.Settings, commands.Expansions],
})

/** A component without props, for the forms that have no prepare. */
export const titled = (text: string) =>
  Html.component({
    name: "Titled",
    model: Schema.Struct({ status: Schema.String }),
    message: Message,
  }).make({
    init: ($) => $.set({ status: "ready" }),
    update: {
      ClickedSave: ($) => $.run(commands.Report.make({ text })),
      Reported: ($, { status }) => $.evolve({ status }),
      ClickedExpand: ($) => $.model,
      Expanded: ($) => $.model,
      Saved: ($) => $.model,
      ChangedSizes: ($) => $.model,
      ChangedExpansion: ($) => $.model,
    },
    view: (h, model) =>
      h.main.children(
        h.button.on("click", Message.ClickedSave()).children("Save"),
        h.output(model.status),
      ),
  })

export const mount = { type: "shadow", host: "json-viewer", root: "json-root" } as const

export default Viewer.implement({
  mount,
  commands,
  component: ViewerApp,
  uses: {
    document: Browser.document,
    readSettings: SettingsStore.read,
    readExpansion: ExpansionStore.read,
    load: Background.Load,
  },
  prepare: ({ document, readSettings, readExpansion, load }) =>
    Effect.gen(function* () {
      const text = document.body.textContent ?? ""
      if (!text.startsWith("{")) return null
      if (text === "{broken") return yield* Effect.die(new Error(`Cannot parse ${text}`))
      const title = yield* load(document.location.href).pipe(Effect.orDie)
      const settings = yield* readSettings().pipe(Effect.orDie)
      const expansion = yield* readExpansion(title).pipe(Effect.orDie)
      return {
        title,
        showSizes: settings.showSizes._tag === "Present" && settings.showSizes.value,
        expanded: expansion._tag === "Present" ? expansion.value : [],
      }
    }),
})
