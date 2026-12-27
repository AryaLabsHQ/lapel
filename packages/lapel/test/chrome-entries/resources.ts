import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"

export const worker = {
  entry: "./worker.ts",
  permissions: { activeTab: "Inspect the selected tab", debugger: "Observe response bodies" },
  hosts: { "https://api.example.test/*": "Sync saved pages" },
}
export const automatic = {
  entry: "./reader.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_start",
} as const
export const popup = { entry: "./popup.ts", title: "Pages", styles: ["../panel/panel.css"] }

export const Capture = Chrome.Worker("Capture", worker)
export const Reader = Chrome.ContentScript("Reader", automatic)
export const Panel = Browser.Popup("Panel", popup)
