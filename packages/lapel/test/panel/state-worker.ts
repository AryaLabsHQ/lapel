import { Effect } from "effect"
import { Worker } from "./state-resources.ts"

let value = 1
export default Worker.implement({
  actions: {
    Get: { uses: {}, run: () => Effect.succeed(value) },
    Set: {
      uses: {},
      run: (_, { amount }) =>
        Effect.sync(() => {
          value = amount
          return true
        }),
    },
  },
})
