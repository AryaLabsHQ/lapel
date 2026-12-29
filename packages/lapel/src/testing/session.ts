import { Context, Effect, Schema, type Scope } from "effect"
import { validId } from "../resource.ts"
import { BrowserService, type BrowserStep, Covers, Installation } from "./protocol.ts"

export type Execute = (step: BrowserStep, site: Error) => Effect.Effect<void, unknown>

export class Driver extends Context.Service<Driver, Execute>()("lapel/testing/Driver") {}

type Run = Effect.Effect<void, unknown, Scope.Scope | Driver>
const Id = Schema.String.check(Schema.makeFilter(validId))

export const BrowserScenario = Schema.Struct({
  id: Id,
  name: Id,
  layer: Schema.Literal("browser"),
  source: Schema.optionalKey(Schema.NonEmptyString),
  installation: Schema.optionalKey(Installation),
  covers: Schema.optionalKey(Covers),
  uses: Schema.Array(BrowserService).check(Schema.isNonEmpty(), Schema.isUnique()),
  run: Schema.declare((value): value is Run => Effect.isEffect(value)),
}).check(
  Schema.makeFilter(({ installation, covers, uses }) =>
    installation
      ? !uses.some(
          (service) => service === "keyboard" || service === "menu" || service === "clipboard",
        ) &&
        (!installation.previous || uses.includes("extension"))
      : (!covers || uses.includes("popup") || uses.includes("newTab")) &&
        !uses.some(
          (service) =>
            service === "extension" ||
            service === "fixture" ||
            service === "fault" ||
            service === "clock",
        ),
  ),
)
export type BrowserScenario = typeof BrowserScenario.Type

/** @internal The worker supplies the channel to one isolated browser session. */
export function runScenario(item: BrowserScenario, execute: Execute) {
  return Effect.scoped(Effect.provideService(item.run, Driver, execute))
}
