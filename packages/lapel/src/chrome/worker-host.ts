import { Effect, Scope } from "effect"
import { activationSetup, startActivated } from "../browser/activation.ts"
import { contentSetup, start } from "../browser/startup.ts"
import { planEntries } from "../plan.ts"
import type { ScriptRegistration } from "../registration.ts"
import { createRegistry, PlanError, Registry, type Resource } from "../resource.ts"
import type { Activation } from "./activation.ts"
import { invokeWorker, type WorkerExchange } from "./channel.ts"
import { type HostImplementation, ShadowRenderer } from "./host.ts"
import * as renderer from "./shadow-renderer.ts"
import { type Method, methods } from "./worker-actions.ts"

/**
 * Mount an automatic entry against a fixture document, including revocation and teardown. Pass the
 * script's activation to run it first. The full entry then waits for `start`, as an inline load does.
 */
export function scriptHost<A = never>(
  resource: Resource<ScriptRegistration>,
  implementation: HostImplementation,
  activation?: Activation<A>,
) {
  const setup = Effect.gen(function* () {
    const graph = createRegistry("ScriptTest")
    const script = yield* Effect.provideService(resource, Registry, graph)
    if (!script.automatic || resource !== implementation.owner)
      return yield* new PlanError({ message: "Expected the automatic script's own implementation" })
    if (!script.activation !== !activation)
      return yield* new PlanError({
        message: activation
          ? `${script.id} declares no activation`
          : `Pass the activation that ${script.id} declares`,
      })
    if (activation) graph.activations.set(script.id, activation)
    const entries = yield* planEntries(graph, script, implementation, script.entry, new Map())
    const lifetime = yield* Scope.fork(yield* Effect.scope)
    const setup = Effect.provideService(implementation.setup(entries), ShadowRenderer, renderer)
    const run = activation
      ? activationSetup(activation, (handoff) => startActivated(setup, handoff), lifetime)
      : contentSetup(setup, lifetime)
    start(run, lifetime)
  })
  return { setup }
}

/**
 * Run a real worker Layer and its listeners against a test Chrome adapter.
 * The caller-owned Scope closes the worker. Planning never imports the popup or
 * script entry, so the test fixture controls which Chrome APIs are available.
 */
export function workerHost(
  resource: Resource<void> & { readonly [methods]: Readonly<Record<string, unknown>> },
  implementation: HostImplementation,
) {
  const setup = Effect.gen(function* () {
    const graph = createRegistry("WorkerTest")
    yield* Effect.provideService(resource, Registry, graph)
    if (!graph.worker || graph.worker.declaration !== resource || resource !== implementation.owner)
      return yield* new PlanError({ message: "Expected the worker's own implementation" })
    for (const { from } of implementation.definitions) {
      for (const caller of from ?? []) yield* Effect.provideService(caller, Registry, graph)
    }
    const entries = yield* planEntries(
      graph,
      graph.worker,
      implementation,
      graph.worker.entry,
      new Map(),
    )
    // A suspended startup must fail here just as it would in a compiled entry,
    // even if the test runner itself is asynchronous.
    start(implementation.setup(entries), yield* Scope.fork(yield* Effect.scope))
  })
  const declared = new Set(Object.values(resource[methods]))
  function from(exchange?: WorkerExchange) {
    function call<S, E>(action: Method<void, S, E>): ReturnType<typeof invokeWorker<void, S, E>>
    function call<P, S, E>(
      action: Method<P, S, E>,
      input: NoInfer<P>,
    ): ReturnType<typeof invokeWorker<P, S, E>>
    function call<P, S, E>(action: Method<P, S, E>, input?: P) {
      if (!declared.has(action))
        return Effect.die(new Error("Expected an action from the worker under test"))
      // Only a void RPC may omit its payload.
      return invokeWorker(action.rpc, input as P, exchange)
    }
    return { call }
  }
  return { setup, from, ...from() }
}
