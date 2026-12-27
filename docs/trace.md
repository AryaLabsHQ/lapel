# Follow a command through the browser

Start a [development session](dev.md) in the extension directory. Trigger an action in that browser, then read its trace from a second terminal in the same directory. For the Markdown It example, the registered toolbar test can trigger the action in Chrome.

```sh
bun lapel test --id Panel/CopyPage --layer toolbar --json
bun lapel trace --last --json
```

In [desktop Firefox](dev.md#develop-in-desktop-firefox), use the popup manually, then run `bun lapel trace --target firefox --last --json`. Automated Firefox toolbar tests require the [isolated runner](browser-tests.md#keep-native-input-isolated).

In a [Safari development session](dev.md#safari), run `bun lapel trace --target safari --last --json`. Until an authenticated extension context reports to the listener, the command returns `LAPEL_SAFARI_TRACE_UNAVAILABLE`. A session can load successfully even if Safari blocks loopback requests.

Reading the trace does not repeat the action. The CLI returns the most recently **started** operation, even if an older one finished later. A command, a standalone binding or a worker request can start a trace. An empty session returns `LAPEL_TRACE_EMPTY`.

## Read the events

- Check `revision` and `stale` first. A stale trace can describe the previous build, an edit awaiting reload or events from different revisions. Each event carries the revision embedded in its own host. A [test-only update](dev.md#reuse-the-accepted-plan) clears earlier traces. Trigger the action again and compare its revision with `session.loaded`. The test plan can have a newer revision.
- Follow one `trace` ID across the popup, the document request (`rpc`), the receiving content script (`action`) and nested bindings. The event with `root: true` identifies the operation. `input` and `message` identify declared Effect UI message tags when available.
- Safari shortcuts and menus inject a static script that cannot carry the worker’s trace ID. The content action starts its own trace with `root: true`. Look there for nested bindings such as `Clipboard/write`. The worker request has a separate ID.
- Count `Clipboard/write` events with `event: "attempt"` to see calls to the clipboard writer. The toolbar fixture replaces that writer with a counting fixture. `ok` records a successful return and `failed` gives a limited reason.
- A command can settle after recovering from a failure. In Markdown It, a successful clipboard write followed by a failed `Storage/lastClip/write` and a `Copied` message with `saved: false` means the copy succeeded and the preview was not saved. Retrying the command would copy again.

The session keeps up to 16 traces in memory, with up to 256 events each. `truncated` indicates overflow. A running command or a popup closed during execution may have no final event. A missing result leaves the outcome unknown.

On Chrome the collector attaches a debugger to the extension service worker. That can keep the worker alive during development. Test idle shutdown and cold starts separately with the production build.

## Privacy

Safari development builds send encrypted, authenticated metadata to a session-specific loopback port. Content scripts relay observations through the extension runtime. Only extension pages hold the key. Keep the development output private and use a production build for distribution. The relay adds no manifest permissions.

Other development builds emit selected metadata through Chrome’s private debugging pipe or Firefox’s console output. Lapel accepts Firefox trace events only with the private prefix generated for that session. Keep secrets out of declared IDs and tags. The projection excludes page contents, URLs, arguments, storage values, shortcut labels, exception details and full UI logs. It does not sanitize other logs written by extension code. Production builds omit the collector hooks and the development request envelope.
