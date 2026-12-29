import * as Test from "@lapeljs/core/browser/testing"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import viewer, { commands, Message, mount, titled, Viewer } from "./viewer.ts"

export const types = Effect.gen(function* () {
  const app = yield* Test.overlay(viewer, { bindings: [] })
  const mounted: boolean = yield* app.mounted
  const model = app.play.root.model()
  if (model) {
    const expanded: readonly string[] = model.expanded
    const sizes: boolean = model.showSizes
    // @ts-expect-error The model has no other fields.
    void model.title
    void [expanded, sizes]
  }
  app.play.root.send(Message.ChangedSizes({ showSizes: mounted }))
  // @ts-expect-error Only the component's messages can be sent.
  app.play.root.send({ _tag: "Unknown" })
  // @ts-expect-error Message fields keep their types.
  app.play.root.send({ _tag: "ChangedSizes", showSizes: "yes" })
  app.play.root.setProps({ title: "", showSizes: true, expanded: [] })
  // @ts-expect-error Props are the component's.
  app.play.root.setProps({ title: 1, showSizes: true, expanded: [] })

  for (const implementation of [
    Viewer.implement({ mount, commands, component: titled("plain") }),
    Viewer.implement({
      mount,
      commands,
      uses: { document: Chrome.document },
      component: ({ document }) => titled(document.title),
    }),
  ]) {
    const direct = yield* Test.overlay(implementation, { bindings: [] })
    const status: string | undefined = direct.play.root.model()?.status
    // @ts-expect-error This component's model has only a status.
    void direct.play.root.model()?.expanded
    void status
  }

  const Automatic = Chrome.ContentScript("Automatic", {
    entry: "./automatic.ts",
    injection: "automatic",
    world: "isolated",
    matches: ["https://example.test/*"],
    runAt: "document_idle",
  })
  // @ts-expect-error Only an overlay's implementation can be mounted.
  yield* Test.overlay(Automatic.implement(Effect.void), { bindings: [] })
})
