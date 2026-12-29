import { Effect } from "effect"
import { Background, Preferences, Saved } from "./resources.ts"

export default Background.implement({
  actions: {
    Theme: {
      uses: { preferences: Preferences.read, saved: Saved.read },
      run: ({ preferences, saved }) =>
        Effect.andThen(saved(), preferences()).pipe(
          Effect.match({ onSuccess: ({ values }) => values.theme, onFailure: () => "unknown" }),
        ),
    },
  },
})
