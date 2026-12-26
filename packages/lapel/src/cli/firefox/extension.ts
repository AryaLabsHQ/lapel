import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import { Diagnostic } from "../protocol.ts"
import { launchFirefox, nativeFirefox } from "./launch.ts"

const Manifest = Schema.Struct({
  browser_specific_settings: Schema.Struct({
    gecko: Schema.Struct({ id: Schema.NonEmptyString }),
  }),
})
const Installed = Schema.Struct({ extension: Schema.NonEmptyString })

export function extensionId(manifest: Uint8Array | undefined) {
  const { browser_specific_settings } = Schema.decodeUnknownSync(Manifest)(
    JSON.parse(new TextDecoder().decode(manifest)),
  )
  return browser_specific_settings.gecko.id
}

export function readId(path: string) {
  return extensionId(readFileSync(join(path, "manifest.json")))
}

// BiDi replaces a temporary extension of the same ID in place. Uninstalling
// between builds would discard the extension's profile data.
export async function openFirefox(
  id: string,
  headless: boolean,
  native: boolean,
  trace?: (line: string) => void,
) {
  const firefox = await launchFirefox(id, headless, native && nativeFirefox(), trace).catch(
    () => {
      throw new Diagnostic({
        code: "LAPEL_DRIVER_UNAVAILABLE",
        phase: "firefox",
        target: "firefox",
        message: "Could not start an isolated Firefox 153+ WebDriver BiDi session.",
        next: "Check Firefox on PATH or set LAPEL_FIREFOX_EXECUTABLE_PATH. For native tests use the disposable Linux runner.",
      })
    },
  )
  let installed = false
  let disconnected = false
  firefox.closed.then(() => {
    disconnected = true
  })
  return {
    firefox,
    async install(path: string) {
      if (readId(path) !== id)
        throw new Error("Firefox extension ID changed. Restart the development session.")
      const { extension } = Schema.decodeUnknownSync(Installed)(
        await firefox.send("webExtension.install", { extensionData: { type: "path", path } }),
      )
      if (extension !== id) throw new Error("Firefox returned an unexpected extension ID")
      installed = true
      return extension
    },
    async [Symbol.asyncDispose]() {
      try {
        if (installed && !disconnected) {
          installed = false
          await firefox.send("webExtension.uninstall", { extension: id })
        }
      } finally {
        await firefox[Symbol.asyncDispose]()
      }
    },
  }
}
