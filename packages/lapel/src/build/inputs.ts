import { Context } from "effect"

// The dev watcher needs the inputs Bun actually selected for each browser
// bundle. Keep absolute paths out of the public build plan and the artifact.
export const BrowserInputs = Context.Reference<Set<string> | undefined>("lapel/build/inputs", {
  defaultValue: () => undefined,
})
