import { chromium } from "playwright"

// An empty directory argument tells Playwright to create and remove its own profile.
// Extension debugging is available only over its private pipe. Effect owns SIGINT and SIGTERM.
export function launchBrowser(headless: boolean) {
  // Isolated Linux CI containers may lack the user namespaces Chrome requires.
  const unsandboxedTest =
    headless && process.platform === "linux" && process.env.LAPEL_TEST_NO_SANDBOX === "1"
  return chromium.launchPersistentContext("", {
    channel: "chromium",
    chromiumSandbox: !unsandboxedTest,
    headless,
    args: ["--enable-unsafe-extension-debugging"],
    ignoreDefaultArgs: ["--disable-extensions"],
    handleSIGINT: false,
    handleSIGTERM: false,
  })
}
