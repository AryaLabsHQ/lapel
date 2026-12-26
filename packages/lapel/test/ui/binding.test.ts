import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Bindings, discover, resolve } from "../../src/binding.ts"
import { Clipboard } from "../../src/chrome/clipboard.ts"
import { ContentUI, mountBinding } from "../../src/chrome/ui.ts"
import { createRegistry, Registry } from "../../src/resource.ts"

test("ContentUI plans without a DOM or extra permissions and rejects popup use", () => {
  const graph = createRegistry("Demo")
  const ui = mountBinding("Panel")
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

test("a named start plans nested permissions in content without mounting", () => {
  const graph = createRegistry("Demo")
  let mounted = false
  const notice = ContentUI("Notice", {
    uses: { copy: Clipboard.write },
    run: ({ copy }) => {
      mounted = true
      return copy("hello")
    },
  })
  const uses = { show: notice.start }
  const plan = discover("Page/Copy", "content", resolve(uses, "content"))
  expect(Effect.runSync(plan.pipe(Effect.provideService(Registry, graph)))).toEqual([
    "Clipboard/write",
    "ContentUI/Notice",
  ])
  expect([...graph.permissions.keys()]).toEqual(["clipboardWrite"])
  expect(mounted).toBe(false)

  // @ts-expect-error A popup cannot open a document-owned UI directly.
  const popup = discover("Panel/Copy", "popup", resolve(uses, "popup"))
  expect(() => Effect.runSync(popup.pipe(Effect.provideService(Registry, graph)))).toThrow(
    "cannot use ContentUI/Notice in popup",
  )
})
