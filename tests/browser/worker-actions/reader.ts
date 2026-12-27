import { Effect } from "effect"
import { Reader, Worker } from "./resources.ts"

export default Reader.implement({
  uses: { register: Worker.Register },
  run: ({ register }) =>
    Effect.gen(function* () {
      const { dataset } = document.documentElement
      dataset.reader = "injected"
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          dataset.reader = yield* Effect.match(register(), {
            onSuccess: () => "registered",
            onFailure: (error) => error._tag,
          })
        }),
      )
      let count = 0
      return {
        Mark: (text) =>
          Effect.sync(() => {
            dataset.mark = text
            dataset.count = String(++count)
            return `${document.title} ${count}`
          }),
      }
    }),
})
