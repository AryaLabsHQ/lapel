import { lstatSync, mkdirSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import type { TargetName } from "../target.ts"
import { Diagnostic } from "./protocol.ts"

export function defaultOutdir(target: TargetName) {
  return target === "chrome" ? "dist" : `dist-${target}`
}

function privateDirectory(dir: string) {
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

export function workdir(entry: string, target: TargetName = "chrome") {
  const root = privateDirectory(join(realpathSync(dirname(entry)), ".lapel"))
  return target === "chrome" ? root : privateDirectory(join(root, target))
}
