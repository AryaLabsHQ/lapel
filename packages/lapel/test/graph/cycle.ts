import { Effect } from "effect"
import * as Chrome from "../../src/chrome/index.ts"
import { Action, Binding } from "../../src/index.ts"

export const Page = Chrome.ContentScript("Page", {
  entry: import.meta.url,
  injection: "on-demand",
  world: "isolated",
  actions: { One: Action.make({}), Two: Action.make({}), Other: Action.make({}) },
})
const Call = Binding.make("Call", {
  uses: { two: Page.Two },
  run: () => {
    throw new Error("Planning ran a binding")
  },
})
export default Page.implement({
  One: {
    uses: { call: Call },
    run: () => {
      throw new Error("Planning ran a handler")
    },
  },
  Two: { uses: { one: Page.One }, run: ({ one }) => one() },
  Other: { uses: {}, run: () => Effect.void },
})
