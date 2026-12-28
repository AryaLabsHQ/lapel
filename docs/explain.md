# Follow a command to its implementation

Choose a reachable ID from `bun lapel inspect --json`. Run `explain` in the directory containing `extension.ts`, or pass the entry after the ID. For example, from the Lapel repository root, try the [Markdown It example](../examples/markdown-it).

```sh
bun lapel explain Panel/CopyPage examples/markdown-it/extension.ts
bun lapel explain Panel/CopyPage examples/markdown-it/extension.ts --target chrome --json
```

Start at the command in `definition`. The locations in `uiHandlers` show where the component issues it. In this example, follow the `document-rpc` binding to `Page/ReadPage`. Its entry and handler are in `src/Page.ts`. Follow the separate local binding to `Binding/CopyAndSave` to see why copying also needs permission to write `Storage/lastClip`.

## Follow a worker mutation

If your project defines a `Panel/SetCapture` command, run these from the extension directory.

```sh
bun lapel explain Panel/SetCapture
bun lapel explain Panel/SetCapture --json
```

- In `actions`, compare the action’s declaration with its worker binding. For [service actions](chrome.md#bind-an-effect-service), follow `service` and `selector` to `handler`. A selector such as `service => service.actions.setCapture` can lead through a layer factory to a function defined in another module. The allowed callers and the presence of an authorization policy describe the declared checks. Only a live request can demonstrate that the worker accepted it.
- Check `invalidates` for queries the command marks stale. Their read actions appear alongside the mutation. A watched query can refetch after the write. See [popup state](panel-state.md).
- Compare permissions on individual `bindings` with the worker’s explicit grants. The worker may have access to more than a single action needs. The report counts host patterns and omits their values.
- Look under `persistence` for declared storage reads and writes. A binding via `Worker/start` is shared across the layer. An action’s `persistenceSites` point to [storage helpers](persistent-state.md) in the implementation module or a service module it references. These locations are leads for reading the code. They cannot establish which values were saved.
- Use `tests` to find registrations for the resource, its callers, dependencies and invalidated queries. Each row gives the registration ID, layer, file and one-based case within that target’s ID and layer group. Browser cases retain the owner and scenario name even when selected through `covers`. Check `matches` to see why a case appears. A focused browser run by covered ID can number its smaller selection differently.

## Limits

Run this command only on trusted projects. Planning imports the extension and test modules, so their top-level code runs. Lapel does not call worker selectors, start service layers, execute handlers or run tests during explanation. It writes no build or verification outputs.

Source locations use project-relative paths and one-based lines. Lapel combines loaded declaration identities with static analysis of local source. Computed selectors, alternate providers, re-exports or generated code can leave parts unresolved. Check `unknowns` and any missing locations before deciding where to edit. The report omits source text, payloads, storage values, fixture contents and permission explanations. Resource IDs, filenames, scenario names and code identifiers remain visible.

Use a [runtime trace](trace.md) to follow an actual call and [verification](verification.md) to select and run tests for an edit.
