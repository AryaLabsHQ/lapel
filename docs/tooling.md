# Develop a Chrome extension

Use Bun 1.5.0. From a checkout of this private repository, run

```sh
bun install --frozen-lockfile
bun lapel create ../page-outline
cd ../page-outline
bun install
bun run typecheck
bun lapel inspect
bun lapel build
```

The starter toggles an outline around the active page with Ctrl+Shift+Y or Command+Shift+Y on macOS. In `resources.ts`, `Page.Mark` declares the action. The shortcut in `extension.ts` targets it and `page.ts` implements it.

The generated `package.json` points to the local framework with a relative `file:` dependency. Lapel resolves symbolic links before computing that path. Keep the checkout available. If you move either folder, update the dependency and run `bun install` again.

When adding Lapel to an existing TypeScript project, enable both `strict` and `exactOptionalPropertyTypes` in `tsconfig.json`, as in the starter. This keeps an omitted field distinct from an explicit `undefined` in typed commands and Effect UI messages.

The local binaries are `lapel` and `create-lapel`. Running `bun create-lapel ../page-outline` is equivalent to the create command above. Choose a new or empty destination. Lapel refuses to replace existing work.

When running the repository tests with a populated Bun cache, set `LAPEL_TEST_OFFLINE=1` to keep the standalone starter installation offline.

## Inspect the plan

`extension.ts` exports the result of `Extension.make` as its default export. Lapel imports this module and evaluates its reachable declarations with your process privileges. Only run these commands on trusted source. Keep module initialization and setup free of side effects. The planner follows `uses` without calling the action handlers.

```sh
bun lapel inspect
bun lapel inspect --json
```

The text report explains which resources request permissions. For the starter, `activeTab` and `scripting` both come from `mark-page → invoke → Page/Mark`. The JSON report includes the manifest, project-relative script paths, bindings and permission reasons. Inspect writes no build files. See [Diagnose an extension edit](agent.md) for API lookup, focused inspection, change reports, test layers and traces.

Pass an entry module after any of `inspect`, `build`, `dev` or `zip` to work from another directory. For example, from this repository run `bun lapel inspect examples/shortcut/extension.ts`. The defaults for source watching, `public/` and `dist/` follow the directory containing the entry. For build, zip and development, `--outdir` selects an absolute path or a path relative to that directory. Machine development (`dev --json`) defaults to `.lapel/dev` to keep generated instrumentation separate from production output.

## Develop in an isolated browser

Install the matching Chrome for Testing binary once, then start development.

```sh
bunx playwright@1.66.1 install --no-shell chromium
bun lapel dev
```

Open a regular web page in the new browser window and try the shortcut. Edit the outline color in `page.ts` and save. After the reload message, refresh the page before trying the shortcut again. Existing tabs can still contain DOM changes made by the previous script.

Each rebuild uses a fresh Bun process. If a build fails or Chrome rejects the extension, Lapel reports the error and watches for the next edit, even on the first load. Successful reloads preserve the extension ID and storage.

Lapel checks source content, including public files and literal relative imports outside the entry directory. See [development sessions](dev.md) for the browser lifecycle and [source tracking](agent.md#read-the-change-report) for exclusions.

Use `--headless` for an unattended browser. Development enables the Chromium sandbox in both modes. Closing the browser or pressing Ctrl+C ends the session and discards its temporary profile. Your normal Chrome profile stays separate.

## Build and package

```sh
bun lapel build
bun lapel zip
```

Build creates an unpacked Manifest V3 extension in `dist/`. For static files, put only distributable assets in `public/`. A file at `public/images/logo.png` appears at `images/logo.png`. Hidden files are skipped. Symbolic links, special files and collisions with generated output fail the build. Match directory casing across all targets. For example, if Lapel generates `content/Page.js`, use `public/content/logo.png`. A capitalized `Content` directory would produce different results on different filesystems.

Programmatic builds opt in to copying assets with `publicDir`. By default the CLI resolves relative resource entries such as `"./page.ts"` from the entry module. If that module re-exports a definition from `src/extension.ts`, export `Extension.at(definition, import.meta.url)` from the nested file to resolve those entries from `src/`. Both the CLI and programmatic builds honor that explicit URL.

When calling `plan` or `build` directly with relative entries, supply the definition’s file URL if it has none. For example, put this in `build.ts` next to `extension.ts` and run `bun build.ts`.

```ts
import { Effect } from "effect"
import { Extension } from "lapel"
import { build } from "lapel/build"
import extension from "./extension.ts"

const project = Extension.at(extension, new URL("./extension.ts", import.meta.url).href)
await Effect.runPromise(
  build(project, {
    outdir: `${import.meta.dir}/dist`,
    publicDir: `${import.meta.dir}/public`,
  }),
)
```

Choose an output directory outside `public/`, including when a symbolic link points into it. Otherwise subsequent builds could copy earlier bundles and ZIPs as assets. Lapel replaces an intact generated directory on successful builds, removing stale files. The hidden `.lapel` file records the generated paths and hashes. If you add or edit output files, move your work aside or choose a fresh `--outdir` before rebuilding.

Zip builds again, verifies the inventory and writes a sibling file such as `dist-6bc294f9b1fb.zip`. The suffix comes from the archive bytes. The manifest is at the root, and the inventory stays out. Identical inputs with the same toolchain produce the same archive. A changed build gets its own filename. Extract the archive to an empty folder to load it unpacked in Chrome.
