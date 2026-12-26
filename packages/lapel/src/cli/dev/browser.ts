import { chromium } from "playwright"

// An empty directory argument tells Playwright to create and remove its own profile.
// Extension debugging is available only over its private pipe. Effect owns SIGINT and SIGTERM.
export function launchBrowser(headless: boolean, display?: Record<string, string>) {
  // Isolated Linux CI containers may lack the user namespaces Chrome requires.
  const unsandboxedTest =
    (headless || display !== undefined) &&
    process.platform === "linux" &&
    process.env.LAPEL_TEST_NO_SANDBOX === "1"
  return chromium.launchPersistentContext("", {
    channel: "chromium",
    chromiumSandbox: !unsandboxedTest,
    headless,
    ...(display && { env: display }),
    args: ["--enable-unsafe-extension-debugging", ...(display ? ["--ozone-platform=x11"] : [])],
    ignoreDefaultArgs: ["--disable-extensions"],
    handleSIGINT: false,
    handleSIGTERM: false,
  })
}
