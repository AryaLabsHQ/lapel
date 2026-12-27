import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"

export const Idle = Chrome.ContentScript("Idle", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["https://fixture.test/read/*"],
  runAt: "document_idle",
})

export default Idle.implement(
  Effect.gen(function* () {
    const { dataset } = document.documentElement
    dataset.idle = dataset.parsed ?? "too early"
    const onChange = ({ popup }: Record<string, chrome.storage.StorageChange>) => {
      if (typeof popup?.newValue === "string") dataset.popup = popup.newValue
    }
    chrome.storage.local.onChanged.addListener(onChange)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => chrome.storage.local.onChanged.removeListener(onChange)),
    )
  }),
)
