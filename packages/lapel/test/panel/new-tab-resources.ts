import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const Settings = Browser.Storage.record("Settings", {
  area: "sync",
  fields: { theme: Schema.Literals(["light", "dark"]), count: Schema.NumberFromString },
})
export const Visits = Browser.Storage.collection("Visits", {
  area: "local",
  prefix: "visit:",
  schema: Schema.NumberFromString,
})
export const Zoom = Browser.Storage("zoom", {
  area: "sync",
  version: 2,
  schema: Schema.NumberFromString,
  migrations: { 1: Schema.Number },
})
export const Unused = Browser.Storage("unused", { version: 1, schema: Schema.Number })

export const NewTab = Chrome.NewTab("NewTab", {
  title: 'My "tab" <1> & more',
  entry: "./new-tab-page.ts",
  styles: ["./new-tab.css"],
  description: 'A "quoted" <page>',
  html: { lang: "fr-CA", class: 'dark "wide"' },
})
export const Bare = Chrome.NewTab("Bare", { title: "Bare", entry: "./new-tab-bare.ts" })
export const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./new-tab-popup.ts" })
export const Recorder = Chrome.ContentScript("Recorder", {
  entry: "./new-tab-script.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_idle",
})
export const Background = Chrome.Worker("Background", {
  entry: "./new-tab-worker.ts",
  actions: { Visit: Action.make({ success: Schema.Number, from: [NewTab] }) },
})
