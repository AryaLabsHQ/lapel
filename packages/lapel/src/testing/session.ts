import { Context, Effect, Schema, type Scope } from "effect"
import { validId } from "../resource.ts"
import { BrowserService, type BrowserStep } from "./protocol.ts"

export type Execute = (step: BrowserStep) => Effect.Effect<void, unknown>

export class Driver extends Context.Service<Driver, Execute>()("lapel/testing/Driver") {}

type Run = Effect.Effect<void, unknown, Scope.Scope | Driver>
const Id = Schema.String.check(Schema.makeFilter(validId))

export const BrowserScenario = Schema.Struct({
  id: Id,
  name: Id,
  layer: Schema.Literal("browser"),
  source: Schema.optionalKey(Schema.NonEmptyString),
  uses: Schema.Array(BrowserService).check(Schema.isNonEmpty(), Schema.isUnique()),
  run: Schema.declare((value): value is Run => Effect.isEffect(value)),
})
export type BrowserScenario = typeof BrowserScenario.Type

/** @internal The worker supplies the channel to one isolated browser session. */
export function runScenario(item: BrowserScenario, execute: Execute) {
  return Effect.scoped(Effect.provideService(item.run, Driver, execute))
}
