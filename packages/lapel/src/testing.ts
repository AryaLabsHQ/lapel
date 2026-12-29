import { type Effect, Schema, type Scope } from "effect"
import type { TargetName } from "./target.ts"

export * as Benchmark from "./testing/benchmark.ts"
export * as BrowserTest from "./testing/browser.ts"
export { expectChecked } from "./testing/checked.ts"
export * as Fixture from "./testing/fixture.ts"

export const localLayers = ["story", "scene", "play", "worker"] as const
export const testLayers = [...localLayers, "chrome", "toolbar", "browser"] as const

/** Register a scoped Effect, without evaluating it during discovery. */
function register<
  const L extends Exclude<(typeof testLayers)[number], "chrome" | "toolbar" | "browser">,
>(layer: L) {
  return (id: string, source: string, run: Effect.Effect<void, unknown, Scope.Scope>) => ({
    id,
    source,
    layer,
    run,
  })
}

/** Limit a registration to the targets that declare its resource. */
export function forTargets<T extends { readonly layer: string }>(
  targets: T["layer"] extends "chrome"
    ? readonly ["chrome"]
    : readonly [TargetName, ...TargetName[]],
  test: T,
) {
  return { ...test, targets }
}

export const story = register("story")
export const scene = register("scene")
export const play = register("play")
export const worker = register("worker")

/** A local page, one toolbar popup interaction and a required text assertion. */
export const ToolbarFixture = Schema.Struct({
  html: Schema.NonEmptyString,
  click: Schema.NonEmptyString,
  expect: Schema.Struct({
    selector: Schema.NonEmptyString,
    text: Schema.NonEmptyString,
    clipboardAttempts: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
})

export const ChromeFixture = ToolbarFixture

/** Exercise the active tab and real toolbar with an intercepted clipboard. */
export function toolbar(id: string, source: string, fixture: typeof ToolbarFixture.Type) {
  return { id, source, layer: "toolbar" as const, fixture }
}

export function chrome(id: string, source: string, fixture: typeof ChromeFixture.Type) {
  return { id, source, layer: "chrome" as const, fixture }
}
