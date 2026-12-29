import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const Theme = Schema.Literals(["light", "dark"])

export const Settings = Browser.Storage.record("Settings", {
  area: "sync",
  fields: { theme: Theme, showSizes: Schema.Boolean },
})

export const Notes = Browser.Storage.record("Notes", {
  area: "local",
  fields: { note: Schema.String },
})

export const Expansion = Browser.Storage.collection("Expansion", {
  area: "local",
  prefix: "expansion:",
  schema: Schema.Struct({ open: Schema.Boolean, savedAt: Schema.Number }),
})

export const NewTab = Chrome.NewTab("NewTab", {
  title: "New Tab <1>",
  entry: "./new-tab.ts",
  styles: ["./new-tab.css"],
  description: 'A "quoted" page',
  html: { class: "dark" },
})

export const Panel = Chrome.Popup("Panel", { title: "Settings", entry: "./popup.ts" })

export const Viewer = Chrome.Overlay("Viewer", {
  entry: "./viewer.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["<all_urls>"],
  broadAccess: "Any address can answer with JSON",
  runAt: "document_idle",
})

export const Probe = Chrome.ContentScript("Probe", {
  entry: "./probe.ts",
  injection: "automatic",
  world: "main",
  matches: ["https://fixture.test/*"],
  runAt: "document_start",
})

export const Reporter = Chrome.ContentScript("Reporter", {
  entry: "./reporter.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["*://*/*", "file:///*"],
  broadAccess: "The fixture reports from local and remote pages",
  runAt: "document_idle",
})

export const Background = Chrome.Worker("Background", {
  entry: "./worker.ts",
  actions: {
    Visit: Action.make({ success: Schema.Number, from: [NewTab, Reporter] }),
  },
})
