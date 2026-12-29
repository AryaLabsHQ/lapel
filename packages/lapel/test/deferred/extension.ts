import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import { Effect } from "effect"
import { Page, Panel } from "./resources.ts"

export default Extension.make(
  "Deferred",
  {
    name: "Deferred modules",
    version: "1",
    targets: [
      Chrome.Target(),
      Firefox.Target({ id: "deferred@lapel.example", dataCollection: { required: ["none"] } }),
    ],
  },
  // A Chrome worker's capability stands in for Chrome itself.
  Effect.all([Panel, Browser.whenSupported(Browser.Capability.serviceWorker, Page)]),
)
