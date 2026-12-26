import { lstatSync, mkdirSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { Diagnostic } from "./protocol.ts"

export function workdir(entry: string) {
  const dir = join(realpathSync(dirname(entry)), ".lapel")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) {
    throw new Diagnostic({
      code: "LAPEL_WORKDIR",
      phase: "cache",
      message: "Expected a real .lapel directory.",
      next: "Move the link or file aside before continuing.",
    })
  }
  return dir
}
