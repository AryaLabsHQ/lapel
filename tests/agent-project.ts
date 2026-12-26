import { copyFileSync, cpSync, existsSync, mkdtempDisposableSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"

// Keep workspace resolution, but never attach to or edit a developer's example.
export function agentProject() {
  const root = resolve(import.meta.dir, "..")
  const example = join(root, "examples/markdown-it")
  const project = mkdtempDisposableSync(join(root, ".lapel-agent-"))
  try {
    // Copy editable files by value, even when a checkout uses file symlinks.
    for (const file of ["extension.ts", "package.json", "lapel.tests.ts", "tsconfig.json"]) {
      const source = join(example, file)
      if (file !== "tsconfig.json" || existsSync(source))
        copyFileSync(source, join(project.path, file))
    }
    for (const folder of ["src", "test", "public"]) {
      cpSync(join(example, folder), join(project.path, folder), { recursive: true })
    }
    symlinkSync(join(example, "node_modules"), join(project.path, "node_modules"), "dir")
    return project
  } catch (error) {
    project[Symbol.dispose]()
    throw error
  }
}
