import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Bindings, discover } from "../../src/binding.ts"
import { ContentUI } from "../../src/chrome/ui.ts"
import { createRegistry, Registry } from "../../src/resource.ts"

test("ContentUI plans without a DOM or extra permissions and rejects popup use", () => {
  const graph = createRegistry("Demo")
  const ui = ContentUI("Panel")
  const plan = (host: "content" | "popup") =>
    Effect.runSync(discover("Show", host, ui).pipe(Effect.provideService(Registry, graph)))
  expect(plan("content")).toEqual(["ContentUI/Panel"])
  expect(graph.permissions.size).toBe(0)
  expect(() => plan("popup")).toThrow("cannot use ContentUI/Panel in popup")
  expect(() =>
    Effect.runSync(
      ui.pipe(
        Effect.provideService(Bindings, {
          mode: "live",
          host: "popup",
          allowed: new Set(["ContentUI/Panel"]),
        }),
      ),
    ),
  ).toThrow("Unplanned binding")
})
