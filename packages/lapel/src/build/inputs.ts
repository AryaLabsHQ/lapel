import { Context } from "effect"

// The dev watcher needs the inputs Bun actually selected for each browser
// bundle. Keep absolute paths out of the public build plan and the artifact.
export const BrowserInputs = Context.Reference<Set<string> | undefined>("lapel/build/inputs", {
  defaultValue: () => undefined,
})

export interface BundleInputs {
  /** A script or stylesheet in the output directory. */
  readonly file: string
  /** Bytes each source file contributes to it, by absolute path. */
  readonly inputs: Readonly<Record<string, number>>
}

export const BrowserBundles = Context.Reference<BundleInputs[] | undefined>("lapel/build/bundles", {
  defaultValue: () => undefined,
})
