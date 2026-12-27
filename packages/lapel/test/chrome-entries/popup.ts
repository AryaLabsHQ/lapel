import { Effect } from "effect"
import { Panel } from "./resources.ts"

export default Panel.mount((root) => {
  const page = root.ownerDocument
  return Effect.gen(function* () {
    const label = page.createTextNode("Mounted")
    root.append(label)
    yield* Effect.addFinalizer(() => Effect.sync(() => label.remove()))
  })
})
