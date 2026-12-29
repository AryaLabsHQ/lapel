import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"

const automatic = {
  injection: "automatic",
  world: "isolated",
  matches: ["https://fixture.test/*"],
} as const

export const Viewer = Chrome.Overlay("Viewer", {
  ...automatic,
  entry: "./viewer.ts",
  activation: { entry: "./detect.ts", load: "inline" },
  runAt: "document_idle",
})

export const Lens = Chrome.ContentScript("Lens", {
  ...automatic,
  entry: "./lens.ts",
  activation: { entry: "./keys.ts", load: "inline" },
  runAt: "document_start",
})

export const Reader = Chrome.ContentScript("Reader", {
  ...automatic,
  matches: ["https://fixture.test/read/*"],
  entry: "./reader.ts",
  activation: { entry: "./click.ts", load: "worker" },
  runAt: "document_start",
})

export const Visits = Browser.Storage.record("Visits", {
  area: "local",
  fields: { opened: Schema.Int },
})

export const Loader = Chrome.Worker("Loader", {
  entry: "./worker.ts",
  permissions: { scripting: "Load the reader after a click" },
  hosts: { "https://fixture.test/*": "Load the reader on articles" },
})
