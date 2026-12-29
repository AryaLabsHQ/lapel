// Blume shows this text above the article and includes it in search results and llms.txt.
export const descriptions: Record<string, string> = {
  "/docs":
    "Build a keyboard shortcut with Bun and Effect, load the extension in Chrome, then trace the shortcut to the code that runs on the page.",
  "/docs/starters":
    "Choose a shortcut, a popup or a complete reading timer. Compare the files each starter creates and try the behavior in Chrome.",
  "/docs/tooling":
    "Create a project, select a desktop browser and inspect the files Lapel generates before you load or package the extension.",
  "/docs/porting":
    "Follow Markdown It from WXT entrypoints to a Lapel extension. Connect a command to its page handler and check the result in a browser.",
  "/docs/capabilities":
    "Compare Chrome, Firefox and Safari support before you choose resources, permissions and browser tests for an extension.",
  "/docs/doctor":
    "Check which development tools and browsers Lapel can find on this machine and identify what a specific test still needs.",
  "/docs/dev":
    "Keep a Chrome session open while you change an extension. Inspect the current page, run a command and check what changed.",
  "/docs/agent":
    "Give a coding agent a way to check an edit. Find affected actions, run the relevant tests and read the evidence for each result.",
  "/docs/explain":
    "Find the code that handles a command and see which services, permissions and tests Lapel associates with the action.",
  "/docs/runtime":
    "Declare typed actions, connect them to handlers and decide which browser resources each part of the extension can use.",
  "/docs/chrome":
    "Run a content script automatically on matching Chrome pages and use a worker to coordinate updates as the reader navigates.",
  "/docs/new-tab":
    "Replace Chrome’s new tab page with an Effect UI component. Keep a note in local storage and follow a synced theme across open tabs.",
  "/docs/panel-state":
    "Connect a popup to a Chrome worker. Read the current value, send a command and refresh the view when the worker changes it.",
  "/docs/persistent-state":
    "Keep a preference when Chrome stops an extension worker. Define the stored value and decide how to read data from an older version.",
  "/docs/browser-tests":
    "Describe an interaction in a test, run it in a browser and check what the user sees after the extension handles the action.",
  "/docs/installed":
    "Install an earlier extension package in a disposable Chrome profile, upgrade it and check that the new version can read the saved state.",
  "/docs/fixtures":
    "Give installed Chrome tests a repeatable set of pages and responses. Combine fixtures and check which requests the browser made.",
  "/docs/journeys":
    "Trigger a command through the installed extension, follow the result into the page and keep evidence of each step in the journey.",
  "/docs/visual":
    "Capture a page or popup in Chrome, compare it with a saved image and inspect the differences before accepting a new baseline.",
  "/docs/diagnostics":
    "Find the first failed check in a test report and use its source location, screenshots and browser evidence to reproduce the failure.",
  "/docs/browser-errors":
    "Check for errors in the extension even when the screen looks right. Find the browser context that reported the error.",
  "/docs/trace":
    "Trace a single command across browser contexts to see where it started, which handler ran and where the result returned.",
  "/docs/benchmark":
    "Measure the time until someone can use a page, set limits for startup size and time and compare a change with an earlier build.",
  "/docs/verification":
    "Choose tests for a local change, inspect the plan and run a clean verification of the packaged extension before release.",
  "/docs/offline":
    "Check a packaged extension in an isolated Chrome profile with local pages and fixtures. Review the evidence for each interaction.",
  "/docs/safari-verification":
    "Build the Markdown It example for Safari on macOS, install it and check the shortcut on a page with the required permissions.",
  "/docs/releases":
    "Maintainers use Tegami to prepare a version of Lapel, review the package contents and publish the approved release to npm.",
  "/cli":
    "Look up Lapel commands, arguments, flags and defaults for creating a project, inspecting an extension and running browser tests.",
  "/api":
    "Find the module that exports a Lapel symbol. Each entry includes a TypeScript signature, an example and links to related APIs.",
  "/api/core":
    "Define actions and their message schemas, connect implementations to resources and describe the extension that Lapel should build.",
  "/api/core/browser":
    "Declare browser resources and permissions shared across targets. Use these APIs for commands, page actions, popups and storage.",
  "/api/core/browser/testing":
    "Write scenarios that drive an extension in a real browser. Inspect the page, control the popup and check the result of each action.",
  "/api/core/chrome":
    "Build a Chrome extension with automatic content scripts, background workers and popups that can watch worker state.",
  "/api/core/chrome/activation":
    "Start an isolated Chrome content script on its first relevant page or shortcut. Keep listeners in order and close the activation when the page can’t use it.",
  "/api/core/firefox":
    "Give a desktop Firefox extension a stable identifier and turn its resources into a build plan for the Firefox target.",
  "/api/core/safari":
    "Select desktop Safari on macOS as a target and generate the Manifest V3 plan for the resources the extension declares.",
  "/api/core/testing":
    "Set up isolated tests for extension code, supply test services and inspect what happens when an action runs or fails.",
}
