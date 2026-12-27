import { Extension } from "@lapeljs/core"
import { plan } from "@lapeljs/core/build"
import type { HostImplementation } from "../../src/chrome/host.ts"

// Exercise the actual entry loader with a different implementation in each serial case.
let candidate: HostImplementation

export { candidate as default }

export function inspect(roots: Extension.Definition["roots"], implementation: HostImplementation) {
  candidate = implementation
  return plan(
    Extension.at(Extension.make("Demo", { name: "Demo", version: "1" }, roots), import.meta.url),
  )
}
