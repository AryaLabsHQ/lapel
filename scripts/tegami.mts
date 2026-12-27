import { type TegamiPlugin, tegami } from "tegami"
import { runCli } from "tegami/cli"
import { github } from "tegami/plugins/github"

const core = "npm:@lapeljs/core"

function requireZeroMajor(version: string | undefined) {
  if (!version || !/^0\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`Only @lapeljs/core 0.x.y releases are approved. Received ${version}.`)
  }
}

const releaseGuard: TegamiPlugin = {
  name: "lapel-release-guard",
  resolve() {
    // Tegami resolves the workspace before both versioning and publishing an existing lock.
    for (const pkg of this.graph.getPackages()) {
      if (pkg.id !== core) this.graph.delete(pkg.id)
    }
    requireZeroMajor(this.graph.get(core)?.version)
  },
  initDraft(draft) {
    draft.addPolicy({
      id: "lapel-zero-major",
      onUpdate({ pkg, packageDraft }) {
        requireZeroMajor(packageDraft.bumpVersion(pkg))
      },
    })
  },
}

export function releaseProject(cwd: string) {
  return tegami({
    cwd,
    npm: {
      client: "bun",
      // The example workspaces consume core but never receive release bumps.
      bumpDep: () => false,
      updateLockFile: true,
      trustedPublish: { provider: "github", workflow: "publish.yml" },
    },
    plugins: [
      releaseGuard,
      github({
        repo: "AryaLabsHQ/lapel",
        pushTags: true,
        versionPr: {
          base: "main",
          branch: "tegami/version-packages",
          create: () => ({ title: "chore(release): prepare @lapeljs/core" }),
        },
      }),
    ],
  })
}

if (import.meta.main) await runCli(releaseProject(process.cwd()))
