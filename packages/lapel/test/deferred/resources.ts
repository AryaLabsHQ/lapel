import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const Span = Schema.Struct({
  from: Schema.Int,
  to: Schema.Int,
  kind: Schema.Literals(["keyword", "string"]),
})
export const TooLong = Schema.TaggedStruct("TooLong", { limit: Schema.Int })

export const Highlighter = Browser.ComputeWorker("Highlighter", {
  entry: "./highlighter.ts",
  actions: {
    highlight: Action.make({
      payload: Schema.Struct({ code: Schema.String }),
      success: Schema.Array(Span),
      error: TooLong,
    }),
    /** Waits until its caller gives up. */
    wait: Action.make({}),
    interruptions: Action.make({ success: Schema.Int }),
    fail: Action.make({ payload: Schema.Literals(["die", "crash"]) }),
  },
})

export const Notes = Browser.Storage.record("Notes", {
  area: "local",
  fields: { exported: Schema.Int },
})

export const Page = Chrome.NewTab("Page", {
  title: "Editor",
  entry: "./page.ts",
  styles: ["./page.css"],
  lazyModules: true,
})

/** Firefox has no new tab page, so its proof runs from a popup. */
export const Panel = Browser.Popup("Panel", {
  title: "Check",
  entry: "./popup.ts",
  lazyModules: true,
})
