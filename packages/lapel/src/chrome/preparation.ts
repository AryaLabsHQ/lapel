import type { Handle, Host } from "../binding.ts"
import type { EarlyDocument, EarlyRead, StartupPlan } from "../browser/prepare.ts"
import { PlanError } from "../resource.ts"

const preparation: unique symbol = Symbol("lapel/preparation")

interface Work {
  readonly read?: EarlyRead
  readonly document?: EarlyDocument
}

/** Work that a page can begin before its own script has loaded. */
export interface Preparation {
  readonly [preparation]: Work & {
    /** The binding, as the plan names it. */
    readonly id: string
  }
}
export type Preparable<H extends Host> = Handle<H, unknown> & Preparation

export const preparable = (id: string, work: Work): Preparation => ({
  [preparation]: { id, ...work },
})

/** Reduce a page's `prepare` to data. It can name only what the page's commands already use. */
export function* planStartup(page: string, list: unknown, bindings: readonly string[]) {
  const invalid = (message: string, binding?: string) =>
    new PlanError({
      message: `${page}: ${message}`,
      details: { code: "LAPEL_PREPARE", resource: page, ...(binding && { binding }) },
    })
  if (!Array.isArray(list)) return yield* invalid("Expected prepare to be a list of bindings")
  const reads = new Map<string, EarlyRead>()
  const documents = new Map<string, EarlyDocument>()
  for (const handle of list as readonly Partial<Preparable<Host>>[]) {
    const found = handle?.[preparation]
    if (!found)
      return yield* invalid("Only storage reads, preferences and document sessions can be prepared")
    const { id, read, document } = found
    if (!bindings.includes(id))
      return yield* invalid(`No command or subscription uses ${id}, so it can't be prepared`, id)
    if (read) reads.set(read.id, read)
    if (document) documents.set(document.id, document)
  }
  if (!reads.size && !documents.size) return undefined
  return { reads: [...reads.values()], documents: [...documents.values()] } satisfies StartupPlan
}
