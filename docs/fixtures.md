# Compose offline fixtures

An [installed Chrome scenario](installed.md) can reuse a setup across cases while each run gets its own profile, storage and HTTP responses. Start with synthetic data. Keep credentials, real account records and private URLs out of fixtures, screenshots and case names.

## Start a case

For the [reading guide](chrome.md), save this as `routes.ts` and add `routes` to the default array in `lapel.tests.ts`. Run [offline verification](offline.md) from the extension directory.

```ts
import { BrowserTest, Fixture } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { Reader } from "./resources.ts"

const site = { origins: ["https://docs.example.test"] }
const returning = { storage: { guideOpened: true } }
const fixture = Fixture.compose(site, returning)
const article: Fixture.Page = {
  url: "https://docs.example.test/guide/tea",
  html: "<article>Brewing tea</article>",
  viewport: { width: 800, height: 480 },
  media: { reducedMotion: "reduce" },
}

export const routes = BrowserTest.scenario("GuideRoutes", {
  target: Reader,
  installation: fixture.installation,
  uses: { page: BrowserTest.Page, storage: BrowserTest.Storage },
  run: (api) =>
    Effect.gen(function* () {
      yield* fixture.setup(api)
      const first = yield* api.page.open(article)
      yield* first.expectScript(Reader)
      yield* first.expectAttached("article > p")
      const second = yield* first.history({
        kind: "pushState",
        url: "https://docs.example.test/guide/coffee",
        append: { selector: "article", html: "<a href='/guide/beans'>Beans</a>" },
      })
      yield* second.expectAttached("article > a")
      yield* second.history({ kind: "back", url: article.url })
    }),
})
```

The reader adds the paragraph. The fixture adds the link. Check the reader's effect before changing routes. The fixture's own changes earn no extension credit.

`compose` combines the declared origins and rejects duplicate storage keys, service routes or previous packages. Call `setup` once inside the Effect. It uses the bindings named `extension`, `network` and `storage` only for parts that need them. Setup configures services before writing raw local storage. The installed worker may have already read its defaults by then. Exercise a cold start if the test depends on startup reads.

For an [upgrade](installed.md#pin-a-previous-build), include `{ previous: { sha256 } }` in the composition and declare `extension: BrowserTest.Extension`. Setup performs the previous-installation step first. Take storage checkpoints before calling `api.extension.upgrade()` and `api.extension.expectSameId()`. Use `page.open` again after replacement.

## Change routes

Use `doc.history` for a same-document transition. Supply the exact absolute destination on the current origin. `pushState` and `replaceState` can append HTML in the same JavaScript task, leaving the old DOM mounted. The driver checks the trusted navigation event at the old URL and the committed entry at the new one. `hash` changes only the fragment. `back` must name the preceding entry in this fixture, so it cannot escape into a previous document. Back restores the URL and leaves DOM updates to the page.

Keep the returned handle. A transition retires the old handle even if the driver loses confirmation. Undeclared navigation fails the case. To start over with new HTML and responses, use `page.navigate`.

Use `fragment: "#:~:text=Brewing"` separately from the document URL to test a text directive. Chrome keeps it on the tab and hides it from the document. Pass the document URL without the directive when going back. Chrome can keep the existing document if only a directive changes. For this reason, `page.navigate` rejects a text directive when the destination matches the current URL apart from the fragment. Open the directive on the first visit or navigate to a different URL before returning.

To catch an extension using the wrong tab, pass `decoy: { url: "https://other.test/", html: "<p>Other</p>", expectAbsent: "reader-panel" }` to `page.open` and include that origin in the installation. Each `yield* doc.expectActive()` checks the exact active tab URL and tests the optional selector on the decoy at that moment. Chrome must already grant the extension visibility of the active URL for either tab check.

Opening the decoy can wake the worker. Open both tabs before `background.terminate()`, then use `page.navigate` on the main tab as the wake trigger. The driver rejects `page.open` with a decoy while the worker is waiting for that trigger.

## Simulate requests

Only the main frame of the fixture tab can fetch its declared `responses`. Use distinct, same-origin GET URLs. Subframes and other tabs cannot consume them. For example, add `responses: [{ url: "https://docs.example.test/items", json: [1, 2] }]` to the article. Trigger the request with `yield* first.fetch("https://docs.example.test/items")`. The driver checks that the request reached its route and saw the expected status. Use a separate assertion for the extension's response to that traffic.

For a worker that talks to a local daemon, declare an exact service route and request `network: Fixture.Network` in `uses`.

```ts
const daemon = "http://127.0.0.1:17381"
const status = { method: "GET", url: daemon + "/status" } as const
const offline = Fixture.compose(site, {
  origins: [daemon],
  services: [{ ...status, unavailable: true }],
})
```

Use `offline.installation` and `yield* offline.setup(api)`. After observing the offline state, replace the response for future requests with `yield* api.network.service({ ...status, status: 503, json: { retry: true } })`. Restore success with `yield* api.network.service({ ...status, json: { ready: true } })`. Trigger the application's own refresh after each change.

**Only the installed extension's service worker can use `network.service`.** A toolbar popup can call a worker action that fetches the data. Direct requests from the toolbar, a preview, a page or a subframe cannot receive these responses. Chrome opens the real toolbar outside Playwright's page routing. The preview follows the same restriction so that preview results cannot imply that a direct toolbar fetch will succeed.

The driver intercepts worker fetches in memory, including loopback. It opens no listening socket. Only the specified method and complete URL, including the query, match. Routes persist through an upgrade until replaced or the case ends. The driver blocks unmatched worker requests. Redirects, credentials in URLs and wildcards are unsupported. Keep the [offline runner](offline.md) isolated and free of listening services. A direct toolbar request can still attempt to reach loopback inside the container.

## Change the environment

Use `yield* doc.viewport({ width: 320, height: 480 })` or `yield* doc.media({ colorScheme: "dark" })` on a live document. Viewport and media settings stay with the tab. Configure [popup previews](visual.md) separately.

Set `time` to Unix milliseconds on the fixture for a fixed starting date. Use `yield* doc.time(1700000000000)` to change it. This affects `Date` in the top-level page's main JavaScript world until full navigation. Timers, performance measurements, isolated content scripts, popup documents and the worker keep real time. An assertion about delayed worker delivery still needs an actual observation interval.

## Restart a worker during a request

For a worker that starts a status fetch when a page opens, request `network: Fixture.Network` and `background: BrowserTest.Background`. Use the declared `status` route above. Trigger the fetch without awaiting the reply in the triggering step.

```ts
yield* network.service({ ...status, stall: true })
yield* page.open(article)
yield* network.expectPending(status)
yield* background.terminate()
yield* page.navigate({ ...article, url: "https://docs.example.test/guide/coffee" })
yield* background.expectRunning()
yield* network.service({ ...status, json: { ready: true } })
```

`expectPending` waits up to four seconds for Chrome to hold a fetch from the installed extension's worker on that exact method and URL. A request from a popup or fixture page cannot satisfy it. The receipt records the observation without the route or body. Keep termination immediately after this check. An application timeout can cancel a request between steps.

Replacing a route aborts its held requests and applies the replacement to future requests. Termination, upgrade and teardown release held requests too. The stall rule itself persists across a restart or upgrade until replaced. Check the extension's own recovery separately, for example by observing a saved queue after the worker wakes. A forced stop and wake alone establish neither successful delivery nor a retry.

## Revoke a page permission

For a declared HTTPS document, grant and then deny notifications on its current origin. Keep the popup closed.

```ts
yield* doc.permission({ name: "notifications", state: "granted" })
yield* doc.permission({ name: "notifications", state: "denied" })
```

Each step changes Chrome's web permission for that origin and verifies the state with `navigator.permissions.query` in the page. The override lasts until changed or the fixture tab closes. The driver never requests a real notification. [Extension permissions](https://developer.chrome.com/docs/extensions/reference/api/permissions) and manifest host access remain unchanged. This check cannot establish how an extension behaves when a user withholds site access.
