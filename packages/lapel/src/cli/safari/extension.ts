import { realpathSync } from "node:fs"
import { Diagnostic, safariSetup } from "../protocol.ts"
import { launchSafari } from "./launch.ts"

export async function openSafari(launch = launchSafari) {
  const driver = await launch().catch(() => {
    throw new Diagnostic({
      code: "LAPEL_DRIVER_UNAVAILABLE",
      status: "blocked",
      phase: "safari",
      target: "safari",
      message: "Could not start a dedicated desktop SafariDriver session.",
      next: safariSetup,
    })
  })
  const { safari, closed } = driver
  const resources = new AsyncDisposableStack()
  resources.use(driver)
  let installed: string | undefined
  async function unload() {
    const id = installed
    // A failed DELETE can still have taken effect. Never repeat it during teardown.
    installed = undefined
    if (id) await safari.uninstall(id)
  }
  resources.defer(unload)
  return {
    safari,
    closed,
    async install(path: string) {
      if (resources.disposed) throw new Error("Safari session closed")
      try {
        await unload()
        installed = await safari.install(realpathSync(path))
        return installed
      } catch {
        // Safari does not replace a stable manifest ID in place. After an
        // uncertain mutation neither the old nor the new build can be trusted.
        // Preserve the install failure if the session DELETE also fails.
        // The driver still stops its owned child in either case.
        await resources.disposeAsync().catch(() => {})
        throw new Diagnostic({
          code: "LAPEL_SAFARI_INSTALL",
          phase: "safari",
          target: "safari",
          message: "SafariDriver could not confirm the extension change. The session has ended.",
          next: "Check the Safari manifest and restart in a fresh session. See docs/dev.md#safari.",
        })
      }
    },
    async [Symbol.asyncDispose]() {
      try {
        await resources.disposeAsync()
      } catch {
        throw new Diagnostic({
          code: "LAPEL_SAFARI_TEARDOWN",
          phase: "safari",
          target: "safari",
          message: "SafariDriver did not confirm extension or session removal.",
          next: "Check that the automation session ended before starting another one.",
        })
      }
    },
  }
}
