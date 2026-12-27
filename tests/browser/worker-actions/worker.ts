import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema } from "effect"
import { Reader, Worker } from "./resources.ts"

const Target = Chrome.Storage.record("Target", {
  area: "local",
  fields: { target: Schema.Struct({ tabId: Schema.Int, documentId: Schema.String }) },
})

export default Worker.implement({
  actions: {
    Register: {
      uses: { sender: Chrome.sender, save: Target.write },
      authorize: (sender) =>
        sender.origin === "https://fixture.test" && sender.tab?.incognito === false,
      run: ({ sender, save }) => {
        const tabId = sender.tab?.id
        const documentId = sender.documentId
        if (tabId === undefined || !documentId) return Effect.die("Missing document")
        return save({ target: { tabId, documentId } }).pipe(Effect.orDie)
      },
    },
    Push: {
      uses: { load: Target.read, mark: Reader.Mark },
      run: ({ load, mark }, text) =>
        Effect.gen(function* () {
          const { target } = yield* load().pipe(Effect.orDie)
          if (target._tag !== "Present") return yield* Effect.fail(target._tag)
          return yield* mark
            .at(target.value)(text)
            .pipe(
              Effect.mapError((error) =>
                error._tag === "TransportError" ? error.stage : error._tag,
              ),
            )
        }),
    },
  },
})
