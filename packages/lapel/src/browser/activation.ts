import { Effect, Exit, Scope } from "effect"
import type { Activation } from "../chrome/activation.ts"
import type { Startup } from "../chrome/host.ts"
import { api } from "./platform.ts"
import { ContentLifetime, contentSetup, start } from "./startup.ts"

/** Shared by two bundles that each carry their own copy of Effect, so it holds only plain values. */
export interface Handoff {
  readonly value: unknown
  readonly active: () => boolean
  readonly close: () => void
  /** Runs before the activation releases its own listeners. */
  readonly onClose: (run: () => void) => void
}

type Load = (handoff: Handoff) => void

export function activationSetup<A>(
  { run }: Activation<A>,
  load: Load,
  scope: Scope.Closeable,
): Startup {
  const setup = Effect.gen(function* () {
    const { active, close } = yield* ContentLifetime
    let ready = false
    let requested: { readonly value: A } | undefined
    const launch = (value: A) => {
      if (!active()) return
      try {
        load({
          value,
          active,
          close,
          onClose: (finalize) => Effect.runSync(Scope.addFinalizer(scope, Effect.sync(finalize))),
        })
      } catch (error) {
        close()
        throw error
      }
    }
    yield* run({
      active,
      close,
      incognito: !active() || api().extension?.inIncognitoContext !== false,
      start: (value) => {
        if (requested || !active()) return
        requested = { value }
        if (ready) launch(value)
      },
    })
    ready = true
    // A request during setup waits until every listener of the activation is in place.
    if (requested) launch(requested.value)
  })
  return contentSetup(setup, scope)
}

export function startActivation<A>(activation: Activation<A>, load: Load): void {
  const scope = Scope.makeUnsafe()
  start(activationSetup(activation, load, scope), scope)
}

/** The full script shares the activation's lifetime instead of watching the page again. */
export function startActivated(setup: Startup, { value, active, close, onClose }: Handoff): void {
  if (!active()) return
  const scope = Scope.makeUnsafe()
  onClose(() => {
    Effect.runFork(Scope.close(scope, Exit.void))
  })
  const lifetime = { active, close, activation: { value } }
  start(Effect.provideService(setup, ContentLifetime, lifetime), scope)
}

declare const chrome: { runtime: { sendMessage(message: object): Promise<unknown> } }

export const activateTag = "lapel/Activate"
// The page has its own globals and cannot see or replace this one.
export const handoffKey = (script: string) => `lapel:handoff:${script}`

/** Ask the worker to inject the full script here. The injected file takes the handoff at most once. */
export const requestScript =
  (script: string): Load =>
  (handoff) => {
    const key = Symbol.for(handoffKey(script))
    const withdraw = () =>
      Reflect.get(globalThis, key) === handoff && Reflect.deleteProperty(globalThis, key)
    Reflect.set(globalThis, key, handoff)
    handoff.onClose(withdraw)
    const settle = (injected: unknown) => {
      // A lost reply can follow a successful injection. Only an untaken handoff proves failure.
      if (injected === true || !withdraw()) return
      console.error(`Could not load the full script for ${script}`)
      handoff.close()
    }
    chrome.runtime.sendMessage({ _tag: activateTag, script }).then(settle, settle)
  }
