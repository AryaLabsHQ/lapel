import { runNative } from "../native.ts"

// Each command owns a separate Chrome profile and offline network namespace.
await runNative([
  ["bun", "packages/lapel/test/cli/installed-package.browser.ts"],
  ["bun", "packages/lapel/test/cli/storage-checkpoints-browser.ts"],
  ["bun", "packages/lapel/test/cli/script-observer.ts"],
  ["bun", "packages/lapel/test/cli/chrome-controls.browser.ts"],
  ["bun", "packages/lapel/test/cli/overlay-controls.browser.ts"],
  ["bun", "packages/lapel/test/cli/fixture-browser.ts"],
  ["bun", "packages/lapel/test/cli/new-tab-installed.browser.ts"],
  ["bun", "packages/lapel/test/cli/lifecycle-installed.browser.ts"],
  ["bun", "tests/browser/installed/browser.ts"],
  ["bun", "tests/browser/installed/experience.ts"],
  ["bun", "tests/browser/installed/stalled.ts"],
  ["bun", "tests/browser/installed/faults.ts"],
  ["bun", "tests/browser/installed/recovery.ts"],
])
