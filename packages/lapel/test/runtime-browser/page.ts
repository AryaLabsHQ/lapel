import { Effect } from "effect"
import * as Chrome from "../../src/chrome/index.ts"
import { Page } from "./contract.ts"

export default Page.implement({
  Read: {
    uses: { doc: Chrome.document },
    run: ({ doc }) => Effect.sync(() => `${doc.title}:${doc.getSelection()}`),
  },
  Copy: {
    uses: { read: Page.Read, copy: Chrome.Clipboard.write },
    run: ({ read, copy }) => Effect.flatMap(read(), copy),
  },
})
