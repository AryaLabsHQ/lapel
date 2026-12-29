import * as Chrome from "@lapeljs/core/chrome"
import { Benchmark } from "@lapeljs/core/testing"

const NewTab = Chrome.NewTab("NewTab", { title: "New Tab", entry: "./new-tab.ts" })
const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./popup.ts" })
const Reader = Chrome.ContentScript("Reader", {
  entry: "./reader.ts",
  injection: "automatic",
  world: "isolated",
  matches: ["https://example.test/*"],
  runAt: "document_idle",
})
const ready = [{ selector: "button", enabled: true }] as const
const page = { url: "https://example.test/", html: "<p>Notes</p>" }

Benchmark.make({
  scenarios: [
    Benchmark.newTab("NewTab", NewTab, { ready }),
    Benchmark.popup("Panel", Panel, { ready }),
    Benchmark.popup("PanelOnPage", Panel, { page: { html: "<p>Notes</p>" }, ready }),
    Benchmark.content("Reader", Reader, { page, ready }),
    Benchmark.content("Json", Reader, {
      page: { url: page.url, contentType: "application/json", body: "{}" },
      ready,
    }),
  ],
})

// @ts-expect-error A popup is not a new tab page.
Benchmark.newTab("Panel", Panel, { ready })
// @ts-expect-error A new tab page has no toolbar popup.
Benchmark.popup("NewTab", NewTab, { ready })
// @ts-expect-error A content script needs a page to run on.
Benchmark.content("Reader", Reader, { ready })
// @ts-expect-error The page needs an address for the script to match.
Benchmark.content("Reader", Reader, { page: { html: "<p>Notes</p>" }, ready })
// @ts-expect-error Something must define when the page is usable.
Benchmark.newTab("NewTab", NewTab, { ready: [] })
// @ts-expect-error Conditions state what must be true, so there is no unfocused check.
Benchmark.newTab("NewTab", NewTab, { ready: [{ selector: "button", focused: false }] })
// @ts-expect-error A new tab has no fixture page.
Benchmark.newTab("NewTab", NewTab, { page, ready })
