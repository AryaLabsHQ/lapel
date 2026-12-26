# Test a browser interaction

A browser scenario names a resource, requests only the services it needs and runs a scoped Effect. Use the same declaration for the scenario and the operation. Lapel resolves the shortcut assigned to that command in the installed extension.

From the Lapel checkout, run the Markdown It acceptance suite with Docker.

```sh
bun run test:native
```

Docker builds a Linux image with the pinned browser and dependencies. The test container runs offline as a separate user. It receives a copy of the workspace with no host profile, display, clipboard or source mount. The browser driver opens its own Xvfb display for native input. This lets a Mac developer run the same keyboard and menu tests as Linux.

## Add a shortcut test

For example, add this case to the array in [Markdown It's browser suite](../examples/markdown-it/test/Browser.cases.ts). The suite already imports `BrowserTest` from `lapel/testing`, `Effect` from `effect` and `Shortcut` and `LastClip` from its resources.

```ts
BrowserTest.scenario("CopyRecipe", {
  source: import.meta.url,
  target: Shortcut,
  uses: {
    page: BrowserTest.Page,
    keyboard: BrowserTest.Keyboard,
    clipboard: BrowserTest.Clipboard,
    storage: BrowserTest.Storage,
  },
  run: ({ page, keyboard, clipboard, storage }) =>
    Effect.gen(function* () {
      yield* page.open({ html: "<title>Tea</title><h2>Boil water</h2>" })
      yield* keyboard.press(Shortcut)
      yield* clipboard.expectText("## Boil water", { contains: true })
      yield* storage.expectFields(LastClip, { kind: "page", title: "Tea" })
    }),
})
```

Register the array by spreading it into the default export of [lapel.tests.ts](../examples/markdown-it/lapel.tests.ts). Use a unique scenario name per target resource and supply `source: import.meta.url` when declaring it in a separate module. Keep initialization free of side effects. Lapel reads the registrations while planning.

On Linux with the browser and Xvfb tools installed, run from `examples/markdown-it`.

```sh
bun lapel api BrowserTest.scenario --json
bun lapel test --layer browser --id copy-as-markdown --json
bun lapel verify --clean --json
```

The focused command runs every browser scenario for the command ID. A development session is optional. [Full verification](verification.md) associates observations with a freshly produced ZIP and checks the other required triggers.

## Pick the right assertion

| Service      | Behavior to exercise                                                                                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Page`       | Open a local HTML fixture, select text in a frame, click a control, observe an element or navigate. Use the new document handle after navigation.                      |
| `Keyboard`   | Deliver the registered shortcut. An explicit key expectation can catch an unintended binding change.                                                                   |
| `Menu`       | Choose a page, frame or selection command on plain text. Avoid links, media and editable controls. For selection menus, select text in the same frame first.                                                                |
| `Popup`      | Activate the installed popup, interact with it and check visible text. Close and reopen to exercise restoration.                                                       |
| `Background` | Terminate background execution and check that a subsequent real event starts it again. Forced termination tests recovery. It does not measure natural idle suspension. |
| `Clipboard`  | Compare text from the isolated system clipboard. Use exact equality for selections.                                                                                    |
| `Storage`    | Check an entire schema-encoded value or compare known fields of a versioned record with `expectFields` when timestamps vary.                                           |

Keep actions sequential within a scenario. Pair every trigger with a visible result in that scenario before another trigger or navigation. For example, a keyboard press followed by a clipboard check establishes input and output together. A test that only sends keys supplies no output evidence.

The driver records which steps used native input, browser automation or a fixture. A programmatic click in a real popup still counts as a programmatic click. Inspect the individual steps when the mode matters. A system clipboard check can establish the final value. Use a separate counting fixture to test the number of write attempts.

## Keep native input isolated

On Linux install Playwright's Chromium binary and runtime libraries plus `xvfb`, `xauth`, `xdotool` and `xclip`. The driver creates the display. Setting an environment variable or pointing it at an existing desktop cannot grant native input. If a display is unavailable, a case that needs one reports `blocked`. Run `bun run test:native` from this repository for the container route.

Use synthetic pages and data. The CLI runs local project code and test Effects with the user's privileges, so use it only with trusted projects. Avoid secrets in public test names and resource IDs.
