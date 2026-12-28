# Build your first extension

The starter gives you a shortcut that draws a green outline around the current page. Press it again to clear the outline.

## Create a project

Use Bun 1.5.0 in a directory where you can create a new folder.

```sh
bunx --package @lapeljs/core create-lapel page-outline
cd page-outline
bun install
bun run typecheck
bun lapel build
```

## Try the shortcut

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select `page-outline/dist`.
3. Open an HTTPS page. Press **Command+Shift+Y** on macOS or **Ctrl+Shift+Y** on Windows or Linux.

If Chrome has already assigned that shortcut, change it at `chrome://extensions/shortcuts`.

## Follow the action

`extension.ts` binds the shortcut to `Page.Mark`. Open `resources.ts` to see the action declaration, then `page.ts` to find its handler. Change the outline color there and rebuild. Reload the extension and refresh the page to try the new color.

```sh
bun lapel explain mark-page --json
```

The report shows why the shortcut needs `activeTab` and `scripting`. Use [the command guide](/docs/explain/) to trace other actions and their permissions.

## Choose your next step

- [Add a popup and a worker](/docs/starters/) to share a reading speed across pages.
- [Target Firefox or Safari](/docs/tooling/#choose-a-browser) and check [which features each browser supports](/docs/capabilities/).
- [Port a WXT extension](/docs/porting/) with a working Markdown example.
- [Test a packaged extension](/docs/verification/) or [diagnose a change with a coding agent](/docs/agent/).
- Look up a [TypeScript API](/api/) or a [CLI command](/cli/).

If you maintain Lapel itself, see the [release process](/docs/releases).
