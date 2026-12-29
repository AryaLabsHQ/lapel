import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Schema } from "effect"
import framework from "../../../package.json" with { type: "json" }
import { digest } from "../revision.ts"
import {
  type EnvironmentTarget,
  environmentName,
  type ImageIdentity,
  reusableImage,
} from "./images.ts"

/** The release `firefox.sha512` pins. Checksums come from Mozilla's SHA512SUMS. */
export const firefoxVersion = "162.0.2"

const BrowsersFile = Schema.Struct({
  browsers: Schema.Array(
    Schema.Struct({ name: Schema.String, browserVersion: Schema.optionalKey(Schema.String) }),
  ),
})

// The Chromium release inside the Playwright version that Lapel pins.
export function chromiumVersion() {
  const playwright = dirname(Bun.resolveSync("playwright/package.json", import.meta.dir))
  const core = dirname(Bun.resolveSync("playwright-core/package.json", playwright))
  const { browsers } = Schema.decodeUnknownSync(BrowsersFile)(
    JSON.parse(readFileSync(join(core, "browsers.json"), "utf8")),
  )
  const version = browsers.find((browser) => browser.name === "chromium")?.browserVersion
  if (!version) throw new Error("Playwright does not name its Chromium version")
  return version
}

export interface Pins {
  readonly bun: string
  readonly playwright: string
  readonly firefox: string
  readonly dockerfile: Uint8Array
  readonly checksums: Uint8Array
}

function currentPins(): Pins {
  return {
    bun: Bun.version,
    playwright: framework.dependencies.playwright,
    firefox: firefoxVersion,
    dockerfile: readFileSync(join(import.meta.dir, "Dockerfile")),
    checksums: readFileSync(join(import.meta.dir, "firefox.sha512")),
  }
}

// Only what reaches the image. A project's files never do.
export function environmentDigest(target: EnvironmentTarget, pins: Pins = currentPins()) {
  const browser = target === "chrome" ? [pins.playwright] : [pins.firefox, digest(pins.checksums)]
  return digest(JSON.stringify([target, pins.bun, digest(pins.dockerfile), ...browser]))
}

export function environmentIdentity(target: EnvironmentTarget, pins: Pins = currentPins()) {
  const identity = {
    kind: "environment",
    target,
    inputs: environmentDigest(target, pins),
    version: target === "chrome" ? chromiumVersion() : pins.firefox,
  } satisfies ImageIdentity
  return { ...identity, name: environmentName(target, identity.inputs) }
}

/** The pinned browser image for a target, shared by every project and run. */
export async function ensureEnvironment(
  docker: readonly string[],
  target: EnvironmentTarget,
  signal?: AbortSignal,
) {
  const pins = currentPins()
  const environment = environmentIdentity(target, pins)
  // Build from exactly the bytes the digest names, with nothing else in the context.
  using context = mkdtempDisposableSync(join(tmpdir(), "lapel-environment-"))
  const file = join(context.path, "Dockerfile")
  writeFileSync(file, pins.dockerfile)
  writeFileSync(join(context.path, "firefox.sha512"), pins.checksums)
  const image = await reusableImage(
    docker,
    environment,
    environment.name,
    {
      file,
      context: context.path,
      stage: "environment",
      args: {
        ENGINE: target,
        BUN_VERSION: pins.bun,
        ...(target === "chrome"
          ? { PLAYWRIGHT_VERSION: pins.playwright }
          : { FIREFOX_VERSION: pins.firefox }),
      },
      // The first build downloads system packages and a browser.
      timeout: 1_200_000,
    },
    signal,
  )
  return { ...environment, ...image }
}
