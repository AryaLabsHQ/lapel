import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { Capture, Reader } from "./automatic-reader.ts"

export default Capture.implement({
  actions: {
    Pause: {
      uses: { set: Reader.SetReading, sender: Chrome.sender },
      run: ({ set, sender }) => {
        const tabId = sender.tab?.id
        if (tabId === undefined || !sender.documentId) return Effect.fail("Offline" as const)
        return set
          .at({ tabId, documentId: sender.documentId })({ read: false })
          .pipe(
            Effect.asVoid,
            Effect.mapError(() => "Offline" as const),
          )
      },
    },
  },
})
