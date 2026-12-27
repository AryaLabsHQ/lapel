import { BrowserTest } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { Capture, Panel, Reader } from "./resources.ts"

const sha256 = process.env.LAPEL_FIXTURE_SHA256
if (!sha256) throw new Error("The installed test harness must pin the previous ZIP")
const origin = "https://collector.test"

const ordinary = BrowserTest.scenario("ReadPanel", {
  target: Panel,
  uses: { page: BrowserTest.Page, popup: BrowserTest.Popup },
  run: ({ page, popup }) =>
    Effect.gen(function* () {
      yield* page.open({ html: "<p>Blank page</p>" })
      yield* popup.open(Panel)
      yield* popup.expectText("#root", "Pending items")
      yield* popup.close()
    }),
})

export default [
  BrowserTest.scenario("Upgrade", {
    target: Capture,
    covers: [Reader, Panel, Capture.Add, Capture.Resume],
    installation: { network: "offline", origins: [origin], previous: { sha256 } },
    uses: {
      extension: BrowserTest.Extension,
      storage: BrowserTest.Storage,
      page: BrowserTest.Page,
      background: BrowserTest.Background,
      popup: BrowserTest.Popup,
    },
    run: ({ extension, storage, page, background, popup }) =>
      Effect.gen(function* () {
        yield* extension.installPrevious()
        yield* storage.seed({
          paused: true,
          privateQueue: ["prior-item"],
          hiddenAccount: "account-id",
        })
        const pending = yield* storage.checkpoint(["paused", "privateQueue", "hiddenAccount"])
        yield* extension.upgrade()
        yield* extension.expectSameId()

        yield* background.terminate()
        yield* page.open({ url: `${origin}/neutral`, html: "<p>Wake</p>" })
        yield* background.expectRunning()
        yield* storage.expectRaw("woke", [], true)
        const shadow = yield* page.navigate({
          url: `${origin}/read/shadow`,
          html: '<div><template shadowrootmode="open"><p>Private shadow</p></template></div>',
        })
        yield* shadow.expectScript(Reader)
        yield* shadow.expectAttached("p")
        yield* shadow.expectAttached("div p")
        const article = yield* page.navigate({
          url: `${origin}/read/article`,
          html: '<p>Private article</p><button id="collect">Collect article</button>',
        })
        yield* article.expectScript(Reader)
        yield* article.expectAttached("p")
        yield* article.expectAttached(":is(p:visible)")
        yield* article.expectAttached(":where(p:visible, aside)")
        yield* storage.expectRaw("paused", [], true)
        yield* article.expectAttached('html[data-collector="ready"]')
        yield* article.expectAction(Reader, Capture.Add, { payload: "ignored-item", success: 1 })
        yield* storage.expectUnchanged(pending, { for: "100 millis" })

        yield* popup.open(Panel)
        yield* popup.expectText("#root", "Pending items")
        // Leave one declared action unobserved in the negative case.
        if (process.env.LAPEL_FIXTURE_SKIP_RESUME) return yield* popup.close()
        yield* popup.click("button")
        yield* storage.expectRaw("queueViewed", [], true)
        yield* popup.expectAction(Capture.Resume, { success: true })
        yield* popup.close()
        yield* article.expectAction(Reader, Capture.Add, { payload: "new-item", success: 2 })
        yield* article.expectAction(Reader, Capture.Add, {
          payload: "new-item",
          error: "PRIVATE_DUPLICATE",
        })
        yield* storage.expectRaw("privateQueue", [], ["prior-item", "new-item"])
        yield* article.click("#collect")
        yield* storage.expectRaw("privateQueue", [], ["prior-item", "new-item", "clicked-item"])
      }),
  }),
  ...(process.env.LAPEL_FIXTURE_SIBLINGS
    ? [
        BrowserTest.scenario("Crashed", {
          target: Capture,
          installation: { network: "offline", origins: [origin] },
          uses: { page: BrowserTest.Page },
          // Exit only the isolated case worker, as if it crashed before its first step.
          run: () => Effect.sync(() => process.exit(7)),
        }),
        BrowserTest.scenario("Fresh", {
          target: Capture,
          covers: [Capture.Resume],
          installation: { network: "offline", origins: [origin] },
          uses: { page: BrowserTest.Page, popup: BrowserTest.Popup },
          run: ({ page, popup }) =>
            Effect.gen(function* () {
              yield* page.open({ url: `${origin}/neutral`, html: "<p>Blank page</p>" })
              yield* popup.open(Panel)
              yield* popup.expectAction(Capture.Resume, { error: "PRIVATE_NO_QUEUE" })
              yield* popup.close()
            }),
        }),
      ]
    : []),
  ...(process.env.LAPEL_FIXTURE_MIXED ? [{ ...ordinary, note: "existing metadata" }] : []),
]
