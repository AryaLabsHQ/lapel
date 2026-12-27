# Keep worker preferences through restarts

Use `Browser.Storage.persistent` when callbacks need an immediate answer while the worker reads storage. Create one cell in the worker's service layer and route all changes to those keys through it. For a single read or write, use [the storage bindings](runtime.md#read-existing-local-storage-keys) directly.

Suppose a reader has a pause switch. Start paused until the first successful read. A missing key means the user has never paused the reader. If the stored flag is unreadable, keep the reader paused.

```ts
import * as Browser from "@lapeljs/core/browser"
import { Context, Effect, Layer, Schema } from "effect"

const Preferences = Browser.Storage.record("Preferences", {
  area: "local",
  fields: { paused: Schema.Boolean },
})

export const uses = { read: Preferences.read, write: Preferences.write }

function makeSettings(api: {
  read: Effect.Success<typeof Preferences.read>
  write: Effect.Success<typeof Preferences.write>
}) {
  return Browser.Storage.persistent({
    cold: { paused: true },
    read: api.read().pipe(
      Effect.map(({ paused }) => ({
        paused: paused._tag === "Present" ? paused.value : paused._tag === "Malformed",
      })),
    ),
    write: (snapshot) => api.write(snapshot),
  })
}

export class Settings extends Context.Service<
  Settings,
  Effect.Success<ReturnType<typeof makeSettings>>
>()("Reader/Settings") {}

export const layer = (api: Parameters<typeof makeSettings>[0]) =>
  Layer.effect(Settings, makeSettings(api))
```

Pass `uses` and `layer` to the [Chrome worker](chrome.md#register-listeners-before-the-first-event). Creating the cell performs no I/O. Callbacks can inspect `settings.current().paused` synchronously. Handlers that need the stored value can wait for `restore`.

```ts
const pause = Effect.gen(function* () {
  const settings = yield* Settings
  yield* settings.restore
  settings.change({ paused: true })
  yield* settings.save()
})
```

A versioned `Browser.Storage` binding fails with `Missing` on the first installation. If absence means a fresh profile, supply a baseline in the bound read before passing it to the cell. Keep other errors visible so a damaged record cannot silently enable a feature.

```ts
const read = readPreferences().pipe(
  Effect.catchTag("StorageError", (error) =>
    error.reason === "Missing" ? Effect.succeed({ paused: false }) : Effect.fail(error),
  ),
)
```

## What happens during a read or write

- Before restore succeeds, `restored()` is false, `committed()` is undefined, `change` ignores edits and `save()` returns false immediately. Concurrent callers share the same read and its outcome. After a failure a later `restore` can try again. After success `restore` leaves the current state alone.
- Use a plain record with immutable values. `change(patch)` replaces top-level fields synchronously. `save()` writes the full record, taking its snapshot when the preceding write finishes. A successful write returns true. A typed failure reaches the caller and leaves local edits visible.
- Use `save(patch)` to publish fields only after a successful write. A later `change` to the same field wins even if that save is waiting or in flight. Each field is independent. Keep authorization and any ordering rules for related fields in your service.
- `committed()` is the decoded baseline or the last snapshot the writer acknowledged. `dirty()` means a local edit occurred after that snapshot was taken, even if a value changed back. `saveFailed()` reports whether the last completed save failed. If a pause failed to save, compare `current().paused` with `committed()?.paused` before warning the user that the next worker may start with a different setting.

Lapel runs a write once by default. A lost acknowledgement can leave the actual stored value uncertain. Only for a replacement that is safe to repeat, supply a finite policy such as `retryIdempotentWrite: { schedule: Schedule.recurs(2), while: (error) => error.reason === "WriteFailed" }` with `Schedule` from `effect`. Each retry takes a fresh snapshot while other saves wait.

An accepted save waits for its turn and finishes through orderly Effect interruption. An abrupt browser shutdown can still discard it. The cell never flushes unsaved edits automatically. Other workers, popups or independent cells can write the same keys without updating this cell.
