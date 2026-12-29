import { Effect } from "effect"
import { Recorder, Visits } from "./new-tab-resources.ts"

export default Recorder.implement({
  uses: { visit: Visits.write },
  run: ({ visit }) => visit(location.href, 1).pipe(Effect.ignore, Effect.forkScoped, Effect.asVoid),
})
