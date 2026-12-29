import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const Notes = Browser.Storage.record("Notes", {
  area: "local",
  fields: { paragraphs: Schema.Array(Schema.String) },
})

export const Editor = Chrome.NewTab("Editor", { title: "Editor", entry: "./editor.ts" })

export const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./panel.ts" })

export const Outline = Chrome.Overlay("Outline", {
  entry: "./outline.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://article.fixture.test/*"],
  runAt: "document_idle",
})
