import { generateKeyPairSync } from "node:crypto"
import { type DisposableTempDir, mkdtempDisposableSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CDPSession } from "playwright"
import { readOutput, writeOutput } from "../../build/output.ts"
import { digest } from "../revision.ts"

export function candidateFiles(outdir: string, expected?: string) {
  const files = readOutput(outdir)
  if (expected !== undefined && digest(readFileSync(join(outdir, ".lapel"))) !== expected)
    throw new Error("The development output changed before loading")
  return files
}

export interface Loader {
  readonly key?: string
  install(path: string): Promise<string>
}

export function chromeLoader(session: CDPSession): Loader {
  return {
    key: generateKeyPairSync("ed25519")
      .publicKey.export({ type: "spki", format: "der" })
      .toString("base64"),
    async install(path) {
      const { id } = await session.send("Extensions.loadUnpacked", { path })
      return id
    },
  }
}

// A browser can read an unpacked extension's popup and scripts long after accepting the
// manifest. Never replace files under a running extension, even while loading a candidate.
// A session-only key preserves Chrome's ID. Firefox declares the ID in its manifest.
export class Installation {
  private current?: DisposableTempDir
  private accepted?: ReturnType<typeof readOutput>

  close() {
    this.current?.remove()
  }

  async load(loader: Loader, outdir: string, files: ReturnType<typeof readOutput>) {
    const candidate = mkdtempDisposableSync(join(tmpdir(), "lapel-dev-"))
    let accepted: { id: string; artifactSha256: string }
    try {
      const copy = new Map(files)
      if (loader.key) {
        const manifest = JSON.parse(new TextDecoder().decode(files.get("manifest.json")))
        copy.set("manifest.json", Buffer.from(JSON.stringify({ ...manifest, key: loader.key })))
      }
      writeOutput(candidate.path, copy)
      const artifactSha256 = digest(readFileSync(join(candidate.path, ".lapel")))
      const id = await loader.install(candidate.path)
      accepted = { id, artifactSha256 }
    } catch (cause) {
      candidate.remove()
      // writeOutput verifies the current inventory first and preserves local modifications.
      if (this.accepted) writeOutput(outdir, this.accepted)
      throw cause
    }
    const previous = this.current
    this.current = candidate
    this.accepted = files
    previous?.remove()
    return accepted
  }
}
