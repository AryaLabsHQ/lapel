import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"

export const Capture = Chrome.Worker("Capture", {
  entry: import.meta.url,
  permissions: {
    webNavigation: "Observe fixture navigations",
    storage: "Share the last navigation and popup state",
  },
  hosts: { "https://fixture.test/*": "Read fixture pages" },
})

export default Capture.implement(
  Effect.sync(() => {
    const boot = crypto.randomUUID()
    chrome.webNavigation.onCommitted.addListener(
      ({ url }) => {
        void chrome.storage.local.set({ boot, url })
      },
      { url: [{ hostEquals: "fixture.test" }] },
    )
  }),
)
