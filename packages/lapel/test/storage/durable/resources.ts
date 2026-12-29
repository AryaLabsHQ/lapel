import { Action } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

export const NewTab = Chrome.NewTab("NewTab", { title: "Note", entry: "./new-tab.ts" })
export const Popup = Browser.Popup("Popup", { title: "Settings", entry: "./popup.ts" })

export const Saved = Browser.Storage.record("Saved", {
  area: "local",
  fields: { note: Schema.String },
})
export const Note = Browser.Storage.document(Saved, "note", { recovery: "draft:" })

export const SettingsStore = Browser.Storage.record("Settings", {
  area: "sync",
  fields: { theme: Schema.String, size: Schema.Finite },
})
export const Preferences = Browser.Storage.preferences(SettingsStore, {
  defaults: { theme: "system", size: 1 },
})

/** These share the declarations above without opening a document or editing preferences. */
export const Background = Chrome.Worker("Background", {
  entry: "./worker.ts",
  actions: { Theme: Action.make({ success: Schema.String, from: [Popup] }) },
})
const pages = {
  injection: "automatic",
  matches: ["https://example.test/*"],
  runAt: "document_idle",
} as const
export const Badge = Chrome.Overlay("Badge", { entry: "./overlay.ts", world: "isolated", ...pages })
export const Probe = Chrome.ContentScript("Probe", { entry: "./probe.ts", world: "main", ...pages })
