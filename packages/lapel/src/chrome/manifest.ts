import { Effect } from "effect"
import type { TargetGraph } from "../plan.ts"
import type { AutomaticScript } from "../registration.ts"
import { PlanError } from "../resource.ts"
import { validHostPattern, validMatches } from "./matches.ts"

interface ContentScript {
  readonly matches: AutomaticScript["matches"]
  readonly js: readonly [string]
  readonly run_at: AutomaticScript["runAt"]
}

export interface ChromeFields {
  readonly browser_specific_settings?: never
  readonly minimum_chrome_version: "106"
  readonly host_permissions?: readonly string[]
  readonly content_scripts?: readonly ContentScript[]
  readonly background?: {
    readonly service_worker: "worker.js"
    readonly type: "module"
    readonly scripts?: never
  }
}

export const chromeFields = /* @__PURE__ */ Effect.fn("Lapel.chromeManifest")(function* (
  { worker, scripts }: TargetGraph,
  background: boolean,
) {
  const hosts = worker ? Object.keys(worker.hosts).sort() : []
  if (worker && !hosts.every(validHostPattern))
    return yield* new PlanError({
      message: `Invalid host permission for ${worker.id}`,
      details: { code: "LAPEL_MANIFEST", target: "chrome", resource: worker.id, field: "hosts" },
    })
  const automatic: ContentScript[] = []
  for (const { id, file, automatic: config } of scripts) {
    if (!config) continue
    const { matches, runAt } = config
    if (!validMatches(matches))
      return yield* new PlanError({
        message: `Invalid match pattern for ${id}`,
        details: { code: "LAPEL_MANIFEST", target: "chrome", resource: id, field: "matches" },
      })
    // Chrome's default world is isolated, including versions before the world key.
    automatic.push({ matches, js: [file], run_at: runAt })
  }
  return {
    minimum_chrome_version: "106",
    ...(background && { background: { service_worker: "worker.js", type: "module" } }),
    ...(hosts.length && { host_permissions: hosts }),
    ...(automatic.length && { content_scripts: automatic }),
  } satisfies ChromeFields
})
