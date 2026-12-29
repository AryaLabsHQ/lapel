import { Effect } from "effect"
import { make, PlanError, Registry, validId } from "../resource.ts"
import { MountImplementation, panelMethods } from "./panel.ts"
import { command, mutation, queries } from "./panel-state.ts"
import type { Mount } from "./popup.ts"

export interface NewTabProps {
  /** Shown in the tab strip and history. */
  readonly title: string
  readonly entry: string
  readonly styles?: readonly string[]
  /** Put modules that the page imports dynamically in files of their own. */
  readonly lazyModules?: boolean
  readonly description?: string
  /** Attributes of the page's root element, applied before any script runs. */
  readonly html?: { readonly lang?: string; readonly class?: string }
}

const language = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/
const optionalText = (value: unknown) =>
  value === undefined || (typeof value === "string" && !!value.trim())

/** Replace Chrome's new tab page. The entry default-exports the result of implement. */
export function NewTab<const Id extends string>(id: Id, props: NewTabProps) {
  const page = make(
    "Chrome.NewTab",
    id,
    Effect.gen(function* () {
      const graph = yield* Registry
      if (graph.target.name !== "chrome")
        return yield* new PlanError({
          message: `Chrome.NewTab ${id} requires a Chrome target`,
          details: {
            code: "LAPEL_TARGET_UNSUPPORTED",
            resource: id,
            target: graph.target.name,
            capability: "Chrome.NewTab",
          },
        })
      const { title, entry, styles = [], description, html = {} } = props
      const { lang = "en" } = html
      if (
        !validId(id) ||
        typeof title !== "string" ||
        !title.trim() ||
        typeof entry !== "string" ||
        !entry.trim() ||
        !optionalText(description) ||
        !optionalText(html.class) ||
        typeof lang !== "string" ||
        !language.test(lang)
      )
        return yield* new PlanError({
          message: `Invalid new tab ${id}. Expected a title, a local entry and nonempty page attributes.`,
          details: { code: "LAPEL_NEW_TAB_CONTRACT", resource: id },
        })
      if (graph.newTab)
        return yield* new PlanError({
          message: "Only one page can replace the new tab",
          details: {
            code: "LAPEL_NEW_TAB_CONTRACT",
            resource: id,
            related: [graph.newTab.id],
          },
        })
      graph.newTab = {
        id,
        title,
        entry,
        styles,
        ...(props.lazyModules && { lazyModules: true }),
        ...(description !== undefined && { description }),
        html: { lang, ...(html.class !== undefined && { class: html.class }) },
        declaration: page,
        bindings: [],
      }
    }),
  )
  return Object.assign(page, panelMethods(id, page, "newtab"), {
    /** Tells a new tab page apart from a popup where only one is accepted. */
    surface: "newtab" as const,
    command,
    query: queries(id, page, "newtab"),
    mutation,
    mount: (run: Mount) => new MountImplementation(page, run),
  })
}
