import { Effect } from "effect"
import { Background, Visits } from "./new-tab-resources.ts"

export default Background.implement({
  actions: {
    Visit: {
      uses: { visits: Visits.entries },
      run: ({ visits }) =>
        visits().pipe(Effect.match({ onSuccess: (all) => all.size, onFailure: () => 0 })),
    },
  },
})
