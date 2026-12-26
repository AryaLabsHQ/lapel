import { existsSync, realpathSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"

// Parents may be aliases or not exist yet. Leave the final component for lstat to check.
export function resolveThroughParent(path: string) {
  const absolute = resolve(path)
  let parent = dirname(absolute)
  while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent)
  return resolve(realpathSync(parent), relative(parent, absolute))
}
