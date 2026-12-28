# Choose a starter

Every starter creates a private TypeScript project for Chrome. Use Bun 1.5.0 and a new or empty directory.

| Template            | What you can try                                                                                  | Access                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `minimal` (default) | Toggle a green outline with **Ctrl+Shift+Y** or **Command+Shift+Y** on macOS.                     | `activeTab` and `scripting` on demand                                            |
| `popup`             | Choose a reading pace in Tempo’s toolbar popup. Close it and reopen it to see the saved estimate. | Local storage                                                                    |
| `complete`          | Use the same popup and see a reading-time estimate over a sample essay.                           | Local storage and an automatic script on `https://journal.example.test/essays/*` |

Start with `minimal` if you plan to add [Firefox or Safari](tooling.md). Both Tempo templates use a Chrome service worker.

## Try Tempo

```sh
bunx --package @lapeljs/core create-lapel tempo --template complete
cd tempo
bun install
bun run typecheck
bun lapel inspect
bun lapel build
```

From a Lapel checkout, use `bun lapel create ../tempo --template complete` and change into `../tempo` instead. The checkout links the local framework. The npm command pins the installed version.

Load `dist/` in a disposable Chrome profile. Open Tempo from the toolbar. The default is 240 words per minute. Select **180** and the sample estimate for 900 words changes from four minutes to five. Choose **Refresh** to read the saved setting again.

The journal address belongs to the offline fixture. Opening a public website won’t trigger the overlay. To see it in the installed extension, run the [offline Chrome check](offline.md) with a local Docker engine.

```sh
bun lapel verify --offline --artifacts .lapel/first --capture-failures --json
```

Look for `status: "passed"` and read `evidence` for each interaction. Open `.lapel/first/tempo-popup.png` and `.lapel/first/tempo-essay.png`. Pick a fresh output directory for each run. The popup-only starter produces just the popup image.

## Follow a setting from the popup to the page

1. In [popup.ts](../packages/lapel/src/cli/starter/tempo/popup.ts), choosing a pace runs the Effect UI command `Panel/Save`. [resources.ts](../packages/lapel/src/cli/starter/tempo/resources.ts) accepts only 180, 240 or 300, and only the popup can send `Preferences/Save`.
2. In [worker.ts](../packages/lapel/src/cli/starter/tempo/worker.ts), `Chrome.Worker.action` selects a method on the `Pace` service. A write stores one number under `wpm`. A missing value uses the default. A malformed value produces a read error. If a reply is lost, **Refresh** reads back the stored value without repeating a write.
3. [readers.ts](../packages/lapel/src/cli/starter/tempo/readers.ts) lists the automatic overlay. The worker allows each reader in that list to request the pace. The popup-only template leaves this list empty. In [overlay.ts](../packages/lapel/src/cli/starter/tempo/overlay.ts), the reader counts words in the first article and asks the worker for the pace. The article text stays on the page. Choose **Recalculate** to pick up a new setting or changed text.

Run `bun lapel explain Preferences/Save --json` to trace the storage bindings. To adapt the reader to your own site, narrow its match pattern to the pages you need, update the fixture URL and origins together, then review the manifest with `bun lapel inspect --json`.

## Read the installed tests

[ChangePace](../packages/lapel/src/cli/starter/tempo/pace-case.ts) checks a real toolbar click, saved data and a keyboard refresh. It then stops the worker and reopens the popup to check that the worker wakes with the saved pace.

[ReadEssay](../packages/lapel/src/cli/starter/tempo/scenario.ts) starts in a separate profile with a [synthetic article and saved preference](../packages/lapel/src/cli/starter/tempo/fixture.ts). It checks the reader’s direct reply and the visible estimate inside a closed shadow root. After the pace changes from 180 to 300, clicking **Recalculate** changes the estimate from two minutes to one. See [command journeys](journeys.md) for how Lapel distinguishes a direct reply from a control changing the UI.
