import * as Browser from "@lapeljs/core/browser"
import { Effect, Schema, Stream } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Background, NewTab, Settings, Visits, Zoom } from "./new-tab-resources.ts"

const describe = (field: Browser.StorageField<unknown>) =>
  field._tag === "Present" ? String(field.value) : field._tag
const list = (entries: ReadonlyMap<string, Browser.StorageField<number>>) =>
  [...entries]
    .map(([key, field]) => `${key}=${describe(field)}`)
    .sort()
    .join(" ")

const Message = UiSchema.TaggedEnum({
  Save: {},
  Clear: {},
  Share: {},
  Visit: {},
  Theme: { value: Schema.String },
  Zoomed: { value: Schema.String },
  Visited: { value: Schema.String },
  Done: { value: Schema.String },
})

export const commands = NewTab.commands(
  Message,
  {
    Load: {
      uses: { settings: Settings.read, zoom: Zoom.read, visits: Visits.entries },
      run: ({ settings, zoom, visits }) =>
        Effect.gen(function* () {
          const { theme } = yield* settings()
          const saved = yield* visits()
          const level = yield* zoom().pipe(
            Effect.map(String),
            Effect.catch(({ reason }) => Effect.succeed(reason)),
          )
          return Message.Done({ value: `${describe(theme)}|${level}|${list(saved)}` })
        }).pipe(Effect.catch(({ reason }) => Effect.succeed(Message.Done({ value: reason })))),
    },
    Save: {
      uses: { settings: Settings.write, zoom: Zoom.write, visits: Visits.write },
      run: ({ settings, zoom, visits }) =>
        settings({ theme: "light" }).pipe(
          Effect.andThen(() => zoom(2)),
          Effect.andThen(() => visits("__proto__", 1)),
          Effect.match({
            onSuccess: () => Message.Done({ value: "saved" }),
            onFailure: ({ reason }) => Message.Done({ value: reason }),
          }),
        ),
    },
    Clear: {
      uses: { settings: Settings.remove, zoom: Zoom.remove, visits: Visits.remove },
      run: ({ settings, zoom, visits }) =>
        settings(["theme"]).pipe(
          Effect.andThen(() => zoom()),
          Effect.andThen(() => visits(["__proto__"])),
          Effect.match({
            onSuccess: () => Message.Done({ value: "cleared" }),
            onFailure: ({ reason }) => Message.Done({ value: reason }),
          }),
        ),
    },
    Share: {
      uses: { copy: Browser.Clipboard.write, shortcuts: Browser.openShortcuts },
      run: ({ copy, shortcuts }) =>
        copy("shared").pipe(
          Effect.andThen(() => shortcuts()),
          Effect.match({
            onSuccess: () => Message.Done({ value: "shared" }),
            onFailure: ({ _tag }) => Message.Done({ value: _tag }),
          }),
        ),
    },
    Visit: {
      uses: { visit: Background.Visit },
      run: ({ visit }) =>
        visit().pipe(
          Effect.match({
            onSuccess: (count) => Message.Done({ value: `visit ${count}` }),
            onFailure: ({ _tag }) => Message.Done({ value: _tag }),
          }),
        ),
    },
  },
  {
    onDefect: (name) => Message.Done({ value: `defect in ${name}` }),
    subscriptions: {
      FollowTheme: {
        uses: { changes: Settings.changes },
        stream: ({ changes }) =>
          changes.pipe(
            Stream.flatMap(({ theme }) =>
              theme ? Stream.succeed(Message.Theme({ value: describe(theme) })) : Stream.empty,
            ),
          ),
      },
      FollowZoom: {
        uses: { changes: Zoom.changes },
        stream: ({ changes }) =>
          changes.pipe(Stream.map((field) => Message.Zoomed({ value: describe(field) }))),
      },
      FollowVisits: {
        uses: { changes: Visits.changes },
        stream: ({ changes }) =>
          changes.pipe(Stream.map((entries) => Message.Visited({ value: list(entries) }))),
      },
    },
  },
)

const Page = Html.component({
  name: "NewTab",
  model: Schema.Struct({
    status: Schema.String,
    theme: Schema.String,
    zoom: Schema.String,
    visits: Schema.String,
    themes: Schema.Number,
  }),
  message: Message,
}).make({
  init: ($) =>
    $.set({ status: "", theme: "", zoom: "", visits: "", themes: 0 }).run(commands.Load.make()),
  update: {
    Save: ($) => $.run(commands.Save.make()),
    Clear: ($) => $.run(commands.Clear.make()),
    Share: ($) => $.run(commands.Share.make()),
    Visit: ($) => $.run(commands.Visit.make()),
    Theme: ($, { value }) => $.evolve({ theme: value, themes: $.model.themes + 1 }),
    Zoomed: ($, { value }) => $.evolve({ zoom: value }),
    Visited: ($, { value }) => $.evolve({ visits: value }),
    Done: ($, { value }) => $.evolve({ status: value }),
  },
  view: (h) =>
    h.main.children(
      h.button.on("click", Message.Save()).children("Save"),
      h.button.on("click", Message.Clear()).children("Clear"),
      h.button.on("click", Message.Share()).children("Share"),
      h.button.on("click", Message.Visit()).children("Visit"),
    ),
  subscriptions: () => [commands.FollowTheme, commands.FollowZoom, commands.FollowVisits],
})

export default NewTab.implement({ component: Page, commands })
