# Follow a command through Chrome

Start a [development session](dev.md) in the extension directory. Trigger an action in that browser, then read its trace from a second terminal in the same directory. For the Markdown It example, the registered Chrome test can trigger the action.

```sh
bun lapel test --id Panel/CopyPage --layer chrome --json
bun lapel trace --last --json
```

Reading the trace does not repeat the action. The CLI returns the most recently **started** operation, even if an older one finished later. A command, a standalone binding or a worker request can start a trace. An empty session returns `LAPEL_TRACE_EMPTY`.

## Read the events

- Check `revision` and `stale` first. A stale trace can describe the previous build, an edit awaiting reload or events from different revisions. Each event carries the revision embedded in its own host.
- Follow one `trace` ID across the popup, the document request (`rpc`), the receiving content script (`action`) and nested bindings. The event with `root: true` identifies the operation. `input` and `message` identify declared Effect UI message tags when available.
- Count `Clipboard/write` events with `event: "attempt"` to see calls to the clipboard writer. The default Chrome test replaces that writer with a counting fixture. `ok` records a successful return and `failed` gives a limited reason.
- A command can settle after recovering from a failure. In Markdown It, a successful clipboard write followed by a failed `Storage/lastClip/write` and a `Copied` message with `saved: false` means the copy succeeded and the preview was not saved. Retrying the command would copy again.

The session keeps up to 16 traces in memory, with up to 256 events each. `truncated` indicates overflow. A running command or a popup closed during execution may have no final event. A missing result leaves the outcome unknown.

The collector attaches a debugger to the extension service worker. That can keep the worker alive during development. Test idle shutdown and cold starts separately with the production build.

## Privacy

Development builds project selected metadata into debug events collected through Chrome's private debugging pipe. Keep secrets out of declared IDs and tags. The projection excludes page contents, URLs, arguments, storage values, shortcut labels, exception details and full UI logs. It does not sanitize other logs written by extension code. Production builds omit the collector hooks and the development request envelope.
