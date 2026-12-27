import {
  chmodSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdtempDisposableSync,
  readFileSync,
} from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { digest } from "../../packages/lapel/src/cli/revision.ts"

const directory = join(import.meta.dir, "webkit")
const sources = ["Host.m", "Input.h", "Input.m"]

export function hostSourceSha256(root = directory) {
  return digest(
    JSON.stringify(sources.map((name) => [name, digest(readFileSync(join(root, name)))])),
  )
}

function build(output: string) {
  if (lstatSync(output, { throwIfNoEntry: false })) throw new Error("Host output already exists")
  // Compile a private snapshot so the digest identifies the exact compiler inputs.
  using stage = mkdtempDisposableSync(join(dirname(output), ".lapel-webkit-"))
  for (const name of sources) copyFileSync(join(directory, name), join(stage.path, name))
  const hash = hostSourceSha256(stage.path)
  const compiled = Bun.spawnSync(
    [
      "/usr/bin/xcrun",
      "--sdk",
      "macosx",
      "clang",
      "-arch",
      "arm64",
      "-mmacosx-version-min=27.0",
      "-fobjc-arc",
      "-Wall",
      "-Wextra",
      "-Werror",
      `-DLAPEL_HOST_SOURCE_SHA256="${hash}"`,
      "-framework",
      "WebKit",
      "-framework",
      "AppKit",
      "-framework",
      "SystemConfiguration",
      "-framework",
      "Carbon",
      "Host.m",
      "Input.m",
      "-o",
      "host",
    ],
    { cwd: stage.path, timeout: 60_000, stderr: "inherit" },
  )
  if (!compiled.success) throw new Error("WebKit host compilation failed")
  const host = join(stage.path, "host")
  chmodSync(host, 0o700)
  const binary = digest(readFileSync(host))
  // Publish atomically. A concurrent writer must never lose its existing path.
  linkSync(host, output)
  return binary
}

if (import.meta.main) {
  const [output, ...extra] = process.argv.slice(2)
  if (process.platform !== "darwin" || !output || !isAbsolute(output) || extra.length)
    throw new Error("On macOS run bun tests/browser/webkit-build.ts /absolute/path/to/new/host")
  console.log(build(output))
}
