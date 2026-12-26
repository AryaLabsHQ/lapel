import { Effect, Schema } from "effect"
import { Action } from "lapel"
import * as Chrome from "lapel/chrome"
import * as ChromeTest from "lapel/chrome/testing"

const Page = Chrome.ContentScript("Page", {
  entry: "./page.ts",
  world: "isolated",
  injection: "on-demand",
  actions: { Read: Action.make({ payload: Schema.Number, success: Schema.String }) },
})
const Size = Chrome.Storage("size", { version: 1, schema: Schema.NumberFromString })

// @ts-expect-error The handler accepts decoded payloads.
ChromeTest.action(Page.Read, (input: string) => Effect.succeed(input))
// @ts-expect-error The handler returns the action's declared success type.
ChromeTest.action(Page.Read, () => Effect.succeed(1))
// @ts-expect-error This action has no typed errors.
ChromeTest.action(Page.Read, () => Effect.fail("error"))
// @ts-expect-error Supply the decoded number, not the encoded string.
ChromeTest.storage(Size, { initial: "4" })
