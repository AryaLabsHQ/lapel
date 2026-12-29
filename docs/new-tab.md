# Replace Chrome's new tab page

This extension opens a note on every new tab. It keeps the note on this computer and follows the reader's theme across devices. An extension with only a new tab has no `action`, popup or background worker in the manifest.

`Chrome.NewTab` requires a Chrome target. Firefox and Safari reject it. Chrome lets one extension replace the page at a time, and it asks people to confirm the change the first time they open a tab.

## Declare the page

```ts resources.ts
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const Theme = Schema.Literals(["light", "dark"])

export const Note = Browser.Storage.record("Note", {
  area: "local",
  fields: { note: Schema.String },
})

export const Settings = Browser.Storage.record("Settings", {
  area: "sync",
  fields: { theme: Theme },
})

export const NewTab = Chrome.NewTab("NewTab", {
  title: "New Tab",
  entry: "./new-tab.ts",
  description: "A note on every new tab",
  html: { lang: "en", class: "dark" },
})
```

`html` sets the language and class of the root element before any script runs. Use the class to avoid a flash of the wrong theme. `lang` defaults to `en`.

To style the page, create `new-tab.css` and add `styles: ["./new-tab.css"]`. The stylesheet can load a packaged font with `url("/fonts/note.woff2")` when `public/fonts/note.woff2` exists. A missing file fails the build.

```ts extension.ts
import { Extension } from "@lapeljs/core"
import { NewTab } from "./resources.ts"

export default Extension.make(
  "Note",
  { name: "Note", version: "1.0.0", author: { email: "team@example.com" } },
  NewTab,
)
```

`author` is optional. Chrome records the address in the manifest.

## Build the page with Effect UI

A new tab takes the same command table and component as a [popup](runtime.md#render-a-popup-with-effect-ui). List a stream under `subscriptions` to follow it for as long as the page is open.

```ts new-tab.ts
import { Effect, Schema, Stream } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { NewTab, Note, Settings, Theme } from "./resources.ts"

const Message = UiSchema.TaggedEnum({
  Loaded: { note: Schema.String, theme: Theme },
  Followed: { theme: Theme },
  Typed: { note: Schema.String },
  Toggled: {},
  Saved: {},
  Failed: {},
})

const Commands = NewTab.commands(
  Message,
  {
    Load: {
      uses: { note: Note.read, settings: Settings.read },
      run: ({ note, settings }) =>
        Effect.all([note(), settings()]).pipe(
          Effect.match({
            onSuccess: ([{ note }, { theme }]) =>
              Message.Loaded({
                note: note._tag === "Present" ? note.value : "",
                theme: theme._tag === "Present" ? theme.value : "dark",
              }),
            onFailure: () => Message.Failed(),
          }),
        ),
    },
    SaveNote: {
      uses: { save: Note.write },
      args: { note: Schema.String },
      mode: "queue",
      run: ({ save }, { note }) =>
        save({ note }).pipe(
          Effect.match({ onSuccess: () => Message.Saved(), onFailure: () => Message.Failed() }),
        ),
    },
    SaveTheme: {
      uses: { save: Settings.write },
      args: { theme: Theme },
      run: ({ save }, { theme }) =>
        save({ theme }).pipe(
          Effect.match({ onSuccess: () => Message.Saved(), onFailure: () => Message.Failed() }),
        ),
    },
  },
  {
    onDefect: () => Message.Failed(),
    subscriptions: {
      FollowTheme: {
        uses: { changes: Settings.changes },
        stream: ({ changes }) =>
          changes.pipe(
            Stream.flatMap(({ theme }) =>
              theme?._tag === "Present"
                ? Stream.succeed(Message.Followed({ theme: theme.value }))
                : Stream.empty,
            ),
          ),
      },
    },
  },
)

const Page = Html.component({
  name: "Note",
  model: Schema.Struct({ note: Schema.String, theme: Theme, status: Schema.String }),
  message: Message,
}).make({
  init: ($) => $.set({ note: "", theme: "dark", status: "Loading" }).run(Commands.Load.make()),
  update: {
    Loaded: ($, { note, theme }) => $.evolve({ note, theme, status: "Ready" }),
    Followed: ($, { theme }) => $.evolve({ theme }),
    Typed: ($, { note }) => $.evolve({ note }).run(Commands.SaveNote.make({ note })),
    Toggled: ($) => {
      const theme = $.model.theme === "dark" ? "light" : "dark"
      return $.evolve({ theme }).run(Commands.SaveTheme.make({ theme }))
    },
    Saved: ($) => $.evolve({ status: "Saved" }),
    Failed: ($) => $.evolve({ status: "Could not use storage" }),
  },
  view: (h, model) =>
    h.main.children(
      h.textarea
        .attr("aria-label", "Note")
        .value(model.note)
        .on("input", ({ value }) => Message.Typed({ note: value })),
      h.button.on("click", Message.Toggled()).children(`Theme: ${model.theme}`),
      h.output.children(model.status),
    ),
  subscriptions: () => [Commands.FollowTheme],
})

export default NewTab.implement({ component: Page, commands: Commands })
```

Changing the theme in one tab updates the others through [the change stream](runtime.md#follow-changes). The stream also reports the page’s own writes. Closing the page removes the storage listener.

If you already own a renderer, use `NewTab.mount((root) => setup)` as you would for a popup.

## Call a worker

An extension with a [Chrome worker](chrome.md) can list the new tab in an action’s `from` array. The worker accepts the request only from the new tab page of the same extension. A new tab has no active-tab grant, so it cannot bind actions of an on-demand content script or `Browser.closePopup`.

## Test it in Chrome

This scenario opens two tabs through Chrome’s own new tab URL and checks that a change in one reaches the other. Export it from `lapel.tests.ts`.

```ts
import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { NewTab } from "./resources.ts"

export default [
  BrowserTest.scenario("theme", {
    target: NewTab,
    uses: { newTab: BrowserTest.NewTab, storage: BrowserTest.Storage },
    run: ({ newTab, storage }) =>
      Effect.gen(function* () {
        yield* storage.seed({ theme: "light" }, { area: "sync" })
        const first = yield* newTab.open(NewTab)
        const second = yield* newTab.open(NewTab)
        yield* second.expectText("button", "Theme: light")
        yield* first.expectText("output", "Ready")
        yield* first.click("button")
        yield* second.expectText("button", "Theme: dark")
        yield* storage.expectAll({ theme: "dark" }, { area: "sync" })
      }),
  }),
]
```

Run `bun lapel test --layer browser --id NewTab`. New tab scenarios need no native display. See [browser tests](browser-tests.md) for the other services.

## Check the package

```sh
bun lapel inspect
bun lapel build
bun lapel zip --json
```

The manifest contains `chrome_url_overrides.newtab` and the `storage` permission. `bun lapel dev` opens the extension in an isolated browser and reloads it after each edit.
