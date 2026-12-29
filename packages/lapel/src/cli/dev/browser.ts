import { chromium } from "playwright"

interface LaunchOptions {
  /** Keep the profile here. Without one Playwright creates and removes its own. */
  readonly directory?: string
  /** Load this unpacked extension before any page, including a restored one. */
  readonly extension?: string
  readonly restore?: boolean
  /** Keep Chrome's back/forward cache, which Playwright turns off. */
  readonly cache?: boolean
}

// Extension debugging is available only over its private pipe. Effect owns SIGINT and SIGTERM.
export function launchBrowser(
  headless: boolean,
  display?: Record<string, string>,
  { directory = "", extension, restore, cache }: LaunchOptions = {},
) {
  // Isolated Linux CI containers may lack the user namespaces Chrome requires.
  const unsandboxedTest =
    (headless || display !== undefined) &&
    process.platform === "linux" &&
    process.env.LAPEL_TEST_NO_SANDBOX === "1"
  return chromium.launchPersistentContext(directory, {
    channel: "chromium",
    chromiumSandbox: !unsandboxedTest,
    headless,
    ...(display && { env: display }),
    args: [
      "--enable-unsafe-extension-debugging",
      ...(display ? ["--ozone-platform=x11"] : []),
      ...(extension ? [`--load-extension=${extension}`] : []),
      ...(restore ? ["--restore-last-session"] : []),
      // Chrome opens restored pages before the driver can intercept their requests.
      ...(directory ? ["--host-resolver-rules=MAP * ~NOTFOUND"] : []),
    ],
    ignoreDefaultArgs: ["--disable-extensions", ...(cache ? ["--disable-back-forward-cache"] : [])],
    handleSIGINT: false,
    handleSIGTERM: false,
  })
}
