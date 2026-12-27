# Run code when a Chrome page opens

Use [on-demand actions](runtime.md) when a click or shortcut starts the work. Use an automatic content script to change every matching page as it loads. Add a worker to handle browser events while the popup is closed. Each can run independently.

This example adds a reading time estimate to the first article on each page under `https://docs.example.test/guide/`. The worker records whether a guide has opened and discards the URL. The popup reads the saved flag.

Start with a [generated project](tooling.md). Move `page.ts` and `lapel.tests.ts` outside the project because they refer to the starter’s shortcut. Put the five files below in the project root, replacing `resources.ts` and `extension.ts`. For the direct Chrome API calls, run `bun add -d @types/chrome@0.3.10` and set `compilerOptions.types` to `["bun", "chrome"]` in `tsconfig.json`.

## Declare access and timing

```ts resources.ts
import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"

export const guide = "https://docs.example.test/guide/"

export const Visits = Chrome.Worker("Visits", {
  entry: "./worker.ts",
  permissions: { storage: "Remember whether a guide has opened" },
  hosts: { "https://docs.example.test/*": "Identify guide URLs in tab updates" },
})

export const Reader = Chrome.ContentScript("Reader", {
  entry: "./reader.ts",
  injection: "automatic",
  world: "isolated",
  matches: [`${guide}*`],
  runAt: "document_idle",
})

export const Panel = Browser.Popup("Panel", {
  entry: "./popup.ts",
  title: "Reading guide",
})
```

The worker’s `permissions` and `hosts` apply to the extension. Give each grant a nonempty reason and omit either map when unused. Lapel combines explicit API grants with permissions inferred from bindings. Direct calls to `chrome.*` have no `uses` graph for the planner to follow.

Keep the two URL lists separate. Worker `hosts` become `host_permissions` and cover the entire host, so their path must be `/*`. Script `matches` select the documents where Chrome injects code and can narrow the path. Here the worker must still check for `/guide/`. Use a named HTTP or HTTPS host. A scheme of `*` covers both. Lapel rejects `<all_urls>`.

```ts extension.ts
import { Effect } from "effect"
import { Extension } from "@lapeljs/core"
import { Panel, Reader, Visits } from "./resources.ts"

export default Extension.make(
  "Guide",
  { name: "Reading guide", version: "1.0.0" },
  Effect.gen(function* () {
    yield* Visits
    yield* Reader
    yield* Panel
  }),
)
```

The default target is Chrome. A plan can have one explicit worker. It shares the service worker with Lapel’s shortcut and menu listeners. Firefox and Safari reject the worker and automatic script declarations.

## Register listeners before the first event

Default-export each declaration’s implementation. Bun imports the entries during planning, so keep browser access inside the Effects. Worker and automatic script setup must finish synchronously. Register listeners first, then use `yield* Effect.forkScoped(work)` for ongoing work. Suspending setup while waiting for a promise fails startup.

```ts worker.ts
import { Effect } from "effect"
import { Visits, guide } from "./resources.ts"

export default Visits.implement(
  Effect.gen(function* () {
    const updated = (_id: number, change: chrome.tabs.OnUpdatedInfo) => {
      if (!change.url?.startsWith(guide)) return
      void chrome.storage.local.set({ guideOpened: true }).catch(() => {
        console.warn("Could not save guide status")
      })
    }
    chrome.tabs.onUpdated.addListener(updated)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => chrome.tabs.onUpdated.removeListener(updated)),
    )
  }),
)
```

Register on every worker start. Keep top-level `await` out of the worker entry and its imports. Chrome can discard the worker and its in-memory state between events. Persist changes as they happen. A finalizer may never run during worker shutdown.

Automatic scripts run in the top frame. Lapel lists them by ID in the manifest. If one setup step depends on another, put both steps in the same Effect so their order is explicit.

## Estimate reading time

An automatic script has no action table. Use `document_idle` here so the article is available. For earlier setup choose `document_start` or `document_end`. At `document_start`, even the body may be missing.

```ts reader.ts
import { Effect } from "effect"
import { Reader } from "./resources.ts"

export default Reader.implement(
  Effect.gen(function* () {
    const article = document.querySelector("article")
    const text = article?.innerText.trim()
    if (!article || !text) return
    const note = document.createElement("p")
    note.textContent = `${Math.ceil(text.split(/\s+/).length / 200)} min read`
    article.prepend(note)
    yield* Effect.addFinalizer(() => Effect.sync(() => note.remove()))
  }),
)
```

## Mount the popup

Use `Panel.mount` for a DOM tree or a renderer you already own. Lapel supplies the root and a scope for each opening. Register the renderer’s teardown with `Effect.addFinalizer`. For [Effect UI commands and their test bindings](runtime.md#render-a-popup-with-effect-ui), use `Panel.implement`.

```ts popup.ts
import { Effect } from "effect"
import { Panel } from "./resources.ts"

export default Panel.mount((root) =>
  Effect.gen(function* () {
    root.textContent = "Checking…"
    root.textContent = yield* Effect.tryPromise(() => chrome.storage.local.get("guideOpened")).pipe(
      Effect.match({
        onFailure: () => "Could not read guide status.",
        onSuccess: (data) =>
          data.guideOpened === true ? "Welcome back." : "Open a guide to begin.",
      }),
    )
  }),
)
```

## Check the package

Run `bun run typecheck`, [inspect the grants](agent.md#inspect-chrome-entries) and run `bun lapel zip`. Load the extracted ZIP in a disposable Chrome profile. Use local fixtures for the example URLs.

1. Open `https://docs.example.test/other/intro` with an article. Expect no reading time and the popup message “Open a guide to begin.”
2. Close the popup and stop the worker. Open the same article at `https://docs.example.test/guide/intro`. Check for one reading time estimate. Reopen the popup and expect “Welcome back.”
3. Reload the article and open the popup again. Check for a single estimate and the same greeting.
