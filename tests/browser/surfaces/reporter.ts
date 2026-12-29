import { Effect } from "effect"
import { Background, Reporter } from "./resources.ts"

export default Reporter.implement({
  uses: { visit: Background.Visit },
  run: ({ visit }) =>
    visit().pipe(
      Effect.match({ onSuccess: String, onFailure: ({ _tag }) => _tag }),
      Effect.tap((result) =>
        Effect.sync(() => {
          document.documentElement.dataset.visit = result
        }),
      ),
      Effect.forkScoped,
      Effect.asVoid,
    ),
})
