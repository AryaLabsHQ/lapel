import {
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  type Layer,
  Redacted,
  Schema,
  type Scope,
  Tracer,
} from "effect"
import { Command, Query } from "effect/ui"
import type { Contract } from "../action.ts"
import * as Binding from "../binding.ts"
import { ActionDefect, TransportError } from "../browser/dispatch.ts"
import { validId } from "../resource.ts"
import type { Method } from "./worker-actions.ts"

type Input = Schema.Void["Type"] | Readonly<Record<string, unknown>>
type Failure<E> = E | ActionDefect | TransportError
type PopupAction<P, S, E> = Pick<Contract<P, S, E>, "rpc" | "id"> &
  Binding.Handle<"popup", unknown, (input: P) => Effect.Effect<S, Failure<E>>>

type Fields<P> = P extends void
  ? Record<never, never>
  : {
      readonly [K in keyof P]-?: Record<never, never> extends Pick<P, K>
        ? Schema.optionalKey<Schema.Codec<Required<P>[K], unknown>>
        : Schema.Codec<P[K], unknown>
    }

function payload<P extends Input, S, E>(action: PopupAction<P, S, E>) {
  const schema = action.rpc.payloadSchema
  const empty = schema.ast._tag === "Void"
  if (!empty && !("fields" in schema))
    throw new Error(`${action.id} requires a struct or void payload for a panel command`)
  // Method keeps the decoded type but erases the concrete struct. Effect UI
  // represents an absent argument list with an empty struct, RPC with void.
  const args: Schema.Top = empty ? Schema.Struct({}) : schema
  return {
    args: args as Schema.Struct<Fields<P>> & Schema.Codec<Command.ArgsOf<Fields<P>>, unknown>,
    input: (args: Command.ArgsOf<Fields<P>>) => (empty ? undefined : args) as P,
  }
}

interface Mapping<P, S, E, Ok, Err, A extends Command.ArgsInput> {
  readonly onSuccess: (value: S, args: P) => Ok
  readonly onFailure: (error: Failure<E>, args: P) => Err
  readonly args?: A & (Command.ArgsOf<A> extends P ? unknown : never)
}

/** Turn one declared page or worker action into a Panel.commands entry. */
export function command<
  P extends Input,
  S,
  E,
  const Ok,
  const Err,
  const A extends Command.ArgsInput = Fields<P>,
>(
  action: PopupAction<P, S, E>,
  options: Mapping<NoInfer<P>, NoInfer<S>, NoInfer<E>, Ok, Err, A> & {
    readonly mode?: Command.Mode
    readonly automatic?: boolean
  },
) {
  const { args, input } = payload(action)
  return {
    uses: { action },
    args: options.args ?? args,
    ...(options.mode !== undefined && { mode: options.mode }),
    ...(options.automatic !== undefined && { automatic: options.automatic }),
    run: (
      { action: invoke }: Binding.Resolved<{ action: typeof action }, "popup">,
      fields: Command.ArgsOf<Fields<P>>,
    ) => {
      const value = input(fields)
      return invoke(value).pipe(
        Effect.match({
          onSuccess: (result) => options.onSuccess(result, value),
          onFailure: (error) => options.onFailure(error, value),
        }),
      )
    },
  }
}

/** Run a worker write once, then reconcile watched queries before delivering its message. */
export function mutation<
  P extends Input,
  S,
  E,
  const Ok,
  const Err,
  const A extends Command.ArgsInput = Fields<P>,
>(
  action: Method<P, S, E>,
  options: Mapping<NoInfer<P>, NoInfer<S>, NoInfer<E>, Ok, Err, A> & {
    readonly automatic?: boolean
    readonly invalidates: readonly MutationTarget[]
    readonly afterRefetch?: Duration.Input
  },
) {
  return {
    ...command(action, options),
    invalidates: options.invalidates,
    afterRefetch: options.afterRefetch === undefined ? "Infinity" : options.afterRefetch,
  }
}

export const querySetup = Symbol("lapel/PanelQuery")
export type MutationTarget = Query.Target & PanelQuery<string>
export interface PanelQuery<Id extends string> {
  readonly Identifier: unknown
  readonly [querySetup]: {
    readonly hold: Query.Patch
    readonly owner: object
    readonly id: `${Id}/${string}`
    readonly uses: Binding.Uses<"popup" | "newtab" | "content">
    readonly automatic: boolean
    readonly layer: Layer.Layer<never, never, Binding.Bindings>
  }
}

declare const identity: unique symbol
type QueryService<Key extends string> = { readonly [identity]: Key }
interface Poll<S> {
  readonly initial: Duration.Input
  readonly max: Duration.Input
  /** Local extension messaging works offline. Use "pause" for network-backed reads. */
  readonly offline?: "continue" | "pause"
  readonly healthy?: (result: S) => boolean
}

function interval<S, Value>(poll: Poll<S>, read: (value: Value) => S) {
  if (poll.offline !== undefined && poll.offline !== "continue" && poll.offline !== "pause")
    throw new Error("Invalid panel offline polling policy")
  const initial = Duration.toMillis(poll.initial)
  const max = Duration.toMillis(poll.max)
  if (!(initial > 0 && max >= initial && Number.isFinite(max)))
    throw new Error("Invalid panel polling interval")
  // The cache retains the original argument object for the life of an entry.
  const delays = new WeakMap<object, number>()
  type Result =
    Pick<Exit.Success<Value>, "_tag" | "value"> | Pick<Exit.Failure<never, unknown>, "_tag">
  const healthy = (value: Value) => {
    try {
      return poll.healthy?.(read(value)) ?? true
    } catch {
      // Keep the successful read. A predicate can throw sensitive worker data.
      return false
    }
  }
  return (result: Result, args: object) => {
    const delay =
      result._tag === "Success" && healthy(result.value)
        ? initial
        : Math.min(max, (delays.get(args) ?? initial) * 2)
    delays.set(args, delay)
    return Duration.millis(delay)
  }
}

const whenVisible = () =>
  Query.Visibility.use((signal) =>
    Effect.callback<void>((resume) => {
      if (signal.get()) return resume(Effect.void)
      const unsubscribe = signal.subscribe((visible) => {
        if (visible) {
          unsubscribe()
          resume(Effect.void)
        }
      })
      return Effect.sync(unsubscribe)
    }),
  )

// Effect UI pauses all interval triggers when navigator.onLine is false. An
// explicit invalidation still respects watchers, live patches and cache scope.
function localPoll<A extends object, S, E>(
  scope: Scope.Scope,
  read: (args: A) => Effect.Effect<S, E>,
  next: (result: Exit.Exit<S, E>, args: A) => Duration.Input,
  invalidate: (args: A) => Effect.Effect<void, never, Query.Cache>,
) {
  // A new read supersedes its entry's deadline. If a watch disappears,
  // invalidate only marks the entry stale, so no new timer is scheduled.
  const timers = new WeakMap<A, Fiber.Fiber<void>>()
  return (args: A) =>
    Effect.gen(function* () {
      const previous = timers.get(args)
      if (previous) yield* Fiber.interrupt(previous)
      const exit = yield* Effect.exit(read(args))
      if (!Exit.hasInterrupts(exit) && !Exit.hasDies(exit)) {
        const timer = Effect.sleep(next(exit, args)).pipe(
          Effect.andThen(whenVisible),
          Effect.andThen(invalidate(args)),
        )
        // Each poll starts a fresh trace, even after a command initiated the last read.
        const scheduled = Effect.forkIn(timer, scope, { startImmediately: true }).pipe(
          Effect.updateContext(Context.omit(Tracer.ParentSpan)<Query.Cache>),
        )
        timers.set(args, yield* scheduled)
      }
      return yield* exit
    })
}

declare global {
  /** Set once any page declares a query. The build reads it after loading the entries. */
  var __LAPEL_QUERIES_DECLARED__: true | undefined
  /** Defined by the build when nothing declared a query, which drops the query runtime. */
  var __LAPEL_NO_QUERIES__: boolean | undefined
}

const leftOut = () => {
  throw new Error("Declare queries while the page's modules load, so the build includes them")
}

export function queries<const Id extends string>(
  id: Id,
  owner: object,
  host: "popup" | "newtab" = "popup",
) {
  // Only a constant branch lets Bun drop the runtime's imports. The stand-in never changes the type.
  return globalThis.__LAPEL_NO_QUERIES__
    ? (leftOut as never) /** Bind a read-only worker action to an Effect UI query service. */
    : function query<
        const Name extends string,
        P extends Input,
        S,
        E,
        const Secret extends boolean = false,
      >(
        name: Name,
        action: Method<P, S, E>,
        options: {
          readonly poll?: Poll<NoInfer<S>>
          readonly redact?: Secret
          readonly staleTime?: Duration.Input
          /** The page reads this by itself, without input. */
          readonly automatic?: boolean
        } = {},
      ) {
        globalThis.__LAPEL_QUERIES_DECLARED__ = true
        if (!validId(name)) throw new Error(`Invalid query: ${id}/${name}`)
        const key = `${id}/${name}` as const
        const { args, input } = payload(action)
        const uses = { action }
        const { successSchema, errorSchema } = action.rpc
        const { redact, poll, staleTime } = options
        type Value = Secret extends true ? Redacted.Redacted<S> : S
        const success = (redact ? Schema.Redacted(successSchema) : successSchema) as Schema.Codec<
          Value,
          unknown
        >
        const error = Schema.Union([
          errorSchema,
          Schema.instanceOf(TransportError),
          Schema.instanceOf(ActionDefect),
        ])
        const next =
          poll &&
          interval<S, Value>(
            poll,
            (value) => (redact ? Redacted.value(value as Redacted.Redacted<S>) : value) as S,
          )
        const local = poll?.offline === "pause" ? undefined : next
        const service = Query.Service<QueryService<typeof key>>()(key, {
          args,
          success,
          error,
          staleTime: staleTime ?? 0,
          refetchInterval: local ? undefined : next,
          refetchOnConnectivity: !local,
          refetchOnVisibility: !local,
        })
        const layer = service.toLayer(
          Effect.gen(function* () {
            const { action: invoke } = yield* Binding.resolve(uses, host)
            const read = (fields: typeof args.Type) =>
              invoke(input(fields)).pipe(
                Effect.map((value) => (redact ? Redacted.make(value) : value) as Value),
              )
            return local ? localPoll(yield* Effect.scope, read, local, service.invalidate) : read
          }),
        )
        const refresh = Command.make(`${key}/refresh`, { mode: "switch" }, () =>
          service.invalidate(),
        )
        return Object.assign(service, {
          // An identity patch pauses a watched value and drops pre-write fetches
          // until the mutation settles, without predicting the worker's new value.
          [querySetup]: {
            id: key,
            owner,
            uses,
            automatic: options.automatic === true,
            layer,
            hold: service.patchAll((value) => value),
          },
          refresh: () => Command.asNoop(refresh.make()),
        })
      }
}
