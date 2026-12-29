/** Runs an overlay's own entry, with fixtures for the browser and TestHost in place of the page. */
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect"
import { HtmlPlay, TestFiles, TestHtmlHost } from "effect/ui/html/testing"
import { TestHost } from "effect/ui/testing"
import { ContentLifetime } from "../browser/startup.ts"
import { planEntries } from "../plan.ts"
import { createRegistry, PlanError, Registry, Resource } from "../resource.ts"
import type { Target } from "../target.ts"
import { OverlayFixtures, OverlayImplementation, ShadowRenderer } from "./host.ts"
import { type Fixture, host, pageControls, prepare } from "./mount-fixture.ts"
import { FixtureError } from "./worker-fixture.ts"

type Play<Model, Message, Events, Props> = HtmlPlay.HtmlPlay<Model, Message, Events, Props>

/** The grants a build would give this entry, from the production planner. */
const plan = Effect.fnUntraced(function* (implementation: OverlayImplementation, target?: Target) {
  const { owner } = implementation
  if (!(owner instanceof Resource))
    return yield* new PlanError({ message: "Expected an overlay implementation" })
  const graph = createRegistry("BrowserTest", target)
  yield* owner.pipe(Effect.provideService(Registry, graph))
  const script = graph.scripts.get(owner.id)
  if (!script) return yield* new PlanError({ message: `${owner.id} is not a content script` })
  const entries = yield* planEntries(graph, script, implementation, script.entry, new Map())
  return { id: owner.id, entries }
})

/** Every member of HtmlPlay but the two that aren't Effects themselves. */
const steps: Record<
  Exclude<keyof HtmlPlay.HtmlPlay<unknown, unknown, unknown>, "root" | "expect">,
  true
> = {
  blur: true,
  change: true,
  click: true,
  drop: true,
  expectIgnored: true,
  expectMount: true,
  fire: true,
  fireElement: true,
  focus: true,
  keydown: true,
  mounted: true,
  press: true,
  submit: true,
  type: true,
}

/**
 * The entry decides when and whether to mount, so the play can't be the tree's own object yet.
 * Steps run at once on a mounted tree, otherwise they wait for it or fail with why there is none.
 */
function deferredPlay<P extends object>(
  current: () => P | undefined,
  ready: Effect.Effect<P, FixtureError>,
  missing: () => FixtureError,
): P {
  const call = (target: object, name: string, args: unknown[]): unknown =>
    Reflect.apply(Reflect.get(target, name), target, args)
  const step = (run: (play: P) => unknown) =>
    Effect.flatMap(ready, (play) => run(play) as Effect.Effect<unknown>)
  const expectLater = (locator: unknown) =>
    new Proxy(
      {},
      {
        get:
          (_, matcher) =>
          (...args: unknown[]) =>
            step((play) => call(call(play, "expect", [locator]) as object, String(matcher), args)),
      },
    )
  // Every member of HtmlPlay is forwarded. The proxy has its type, not its own implementation.
  return new Proxy(
    {},
    {
      get(_, name) {
        const play = current()
        if (name === "root") {
          if (!play) throw missing()
          return Reflect.get(play, name)
        }
        if (typeof name !== "string" || (name !== "expect" && !Object.hasOwn(steps, name)))
          return undefined
        return (...args: unknown[]) => {
          if (play) return call(play, name, args)
          return name === "expect" ? expectLater(args[0]) : step((later) => call(later, name, args))
        }
      },
    },
  ) as P
}

/**
 * Run a Chrome.Overlay entry as its page would, with a fixture for every binding it uses.
 * Preparation may still be running when this returns. Yield `mounted` before reading the model.
 */
export const overlay = Effect.fnUntraced(function* <Model, Message, Events, Props>(
  implementation: OverlayImplementation<Model, Message, Events, Props>,
  options: { readonly bindings: readonly Fixture[]; readonly target?: Target },
) {
  if (!(implementation instanceof OverlayImplementation))
    return yield* new FixtureError({ message: "Expected the result of an overlay's implement" })
  const state = host()
  yield* prepare(implementation, options.bindings, state, "content", options.target)
  const { id, entries } = yield* plan(implementation, options.target)

  const context = yield* Layer.build(
    Layer.mergeAll(TestHost.layer(), TestHtmlHost.layer(), TestFiles.layer),
  )
  const page = yield* Scope.fork(yield* Effect.scope)
  const settled = yield* Deferred.make<boolean, FixtureError>()
  let play: Play<Model, Message, Events, Props> | undefined
  let failure: FixtureError | undefined
  let left = false

  // Leaving a page waits for nothing. HtmlPlay's end check only runs when nothing is in flight.
  const close = Effect.suspend(() => {
    Deferred.doneUnsafe(settled, Effect.succeed(false))
    const idle = !play || play.root.pending().length === 0
    return Scope.close(page, idle ? Exit.void : Exit.interrupt())
  })
  const lifetime = {
    active: () => page.state._tag !== "Closed",
    close: () => {
      Effect.runFork(close)
    },
  }

  const renderer: ShadowRenderer["Service"] = {
    // The root is only handed to renderComponent, which draws on TestHost instead.
    mountShadow: (_id, _mount, _lifetime, render) => render({} as HTMLElement, lifetime.close),
    // Stands in for BrowserHost.mountEffect. The entry only waits for it, never reads its result.
    renderComponent: ((
      component: Parameters<typeof HtmlPlay.make>[0],
      props: Parameters<typeof HtmlPlay.make>[1],
    ) =>
      HtmlPlay.make(component, props).pipe(
        Effect.tap((mounted) =>
          Effect.sync(() => {
            // The entry erased the component's types. `implementation` still carries them.
            play = mounted as unknown as Play<Model, Message, Events, Props>
            Deferred.doneUnsafe(settled, Effect.succeed(true))
          }),
        ),
        Effect.orDie,
        Effect.provide(context),
      )) as unknown as ShadowRenderer["Service"]["renderComponent"],
  }

  yield* implementation.setup(entries).pipe(
    Effect.provideService(ContentLifetime, lifetime),
    Effect.provideService(ShadowRenderer, renderer),
    Effect.provideService(OverlayFixtures, {
      overrides: state.overrides,
      failed: (message) => {
        failure = new FixtureError({ message })
        Deferred.doneUnsafe(settled, Effect.fail(failure))
      },
    }),
    Scope.provide(page),
  )

  const missing = () =>
    failure ??
    new FixtureError({
      message: !Deferred.isDoneUnsafe(settled)
        ? `Overlay ${id} is still preparing. Yield mounted first`
        : left
          ? `Overlay ${id} was closed before it mounted`
          : `Overlay ${id} declined this page: prepare returned null`,
    })
  const ready = Deferred.await(settled).pipe(
    Effect.flatMap(() => (play ? Effect.succeed(play) : Effect.fail(missing()))),
  )

  return {
    /** False when prepare returned null. Fails if the overlay could not start. */
    mounted: Deferred.await(settled),
    play: deferredPlay(() => play, ready, missing),
    files: Context.get(context, TestFiles.TestFiles),
    ...pageControls(state, context),
    /** Close the overlay as leaving the page does. */
    unmount: Effect.suspend(() => {
      left = true
      return close
    }),
    active: Effect.sync(() => ({
      subscriptions: [...state.backings.values()].reduce(
        (count, { listeners }) => count + listeners.size,
        0,
      ),
    })),
  }
})
