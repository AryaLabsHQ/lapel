# Check a production ZIP in Chrome

Run this from a trusted extension project with its dependencies and the [development browser](tooling.md#develop-in-an-isolated-browser) installed.

```sh
bun lapel verify --clean --json
```

Pass an entry path after `verify` to use another project. A running `lapel dev` session can stay open. Verification uses its own temporary files and headless Chrome profile. It leaves your existing output, ZIPs and development session alone.

1. If the entry directory contains `tsconfig.json`, Lapel uses the project's installed TypeScript with `--noEmit` and an empty, temporary incremental cache. The same compiler run overrides `noCheck` and uses `--listFiles` to confirm that the extension definition participated. A missing compiler, type errors or an excluded definition stop verification before packaging. A missing config reports `skipped-no-config`.
2. Lapel runs the production `zip` command in a fresh process. It checks the archive against the build inventory, compares every file byte for byte and installs the extracted files in a new Chrome profile. The report records the package's full SHA-256 digest, byte count and file count in `artifact`. Verification discards the temporary package when done. To keep a ZIP, run `bun lapel zip` and compare its digest with `artifact.sha256`.
3. Lapel checks that each registration in `lapel.tests.ts` targets a reachable resource. When a TypeScript config exists, Lapel compares the same compiler file list with every TypeScript content script and popup entry in the plan. String paths such as `entry: "./page.ts"` can point to files TypeScript never imports. A missing entry fails the typecheck before Chrome starts.
4. Chrome must enable the extension even when there are no tests. Lapel runs each registered group once. Chrome scenarios use the extracted extension. The other layers run their registered Effects in separate Bun processes.

If you see `VerifyEntryExcluded`, add the files named in `source` and `related` to `files` or `include` in the adjacent config. A solution config with only project references can succeed without checking any source. A typecheck marked `incomplete` means the compiler accepted the definition but verification stopped before it could confirm all browser entries.

If your extension definition is JavaScript and the project has a `tsconfig.json`, enable `allowJs` and include the definition in the compiler's file list. Enable `checkJs` as well if you want TypeScript to report errors in JavaScript files.

The `revision` identifies the tracked project sources. Updating a dependency or the compiler can change the ZIP without changing that revision. Use `artifact.sha256` to identify the exact package Chrome checked.

Read `checks` to distinguish passed, failed and unattempted steps. `checks.chrome` records installation and enablement. Look for a `chrome` layer in `receipts` for evidence of an interaction. If no tests are registered, `checks.scenarios` is `skipped-no-scenarios` and `receipts` is empty. Unregistered tests, including standalone browser suites and Bun test files, still need their own commands.

The compiler and production ZIP command each have a 30-second limit. A failed step or a detected source change exits nonzero with `ok: false`. The `diagnostics` array gives the phase and next action without forwarding project logs or causes. If `stale` is true, run verification again after the edits settle. A successful report can include explicit skips.

## Measure the agent loop

From the Lapel repository root, use Bun 1.5.0 and run

```sh
bun run bench:agent
```

This copies the Markdown It reference into a disposable project. It times API lookup, inspection, browser startup and the initial check once. Each of three trials edits the extension name, waits for the same browser to load that revision, runs a changed-file check and a second check without edits, inspects the project twice, runs the four layers for `Panel/CopyPage` and reads the last trace. A final clean verification runs while the development session is still open. Pass a positive trial count such as `bun run bench:agent 5` to collect more samples.

The JSON includes individual wall-clock measurements in milliseconds, the Bun version, platform, final source revision and ZIP digest. Each CLI timing includes process startup. The edit-to-reload measurement includes change detection, bundling and Chrome acceptance. Compare runs on the same machine and toolchain. The benchmark checks results and revision identity before reporting timings. Both changed-file checks must report `planOrigin` as `dev`.
