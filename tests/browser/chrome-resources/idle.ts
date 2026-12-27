import { Effect } from "effect"
import * as Chrome from "lapel/chrome"

export const Idle = Chrome.ContentScript("Idle", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["https://fixture.test/read/*"],
  runAt: "document_idle",
})

export default Idle.implement(
  Effect.sync(() => {
    const { dataset } = document.documentElement
    dataset.idle = dataset.parsed ?? "too early"
    chrome.storage.local.onChanged.addListener(({ popup }) => {
      if (typeof popup?.newValue === "string") dataset.popup = popup.newValue
    })
  }),
)
