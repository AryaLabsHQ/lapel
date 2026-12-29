import { Data, Effect } from "effect"

export class LazyModuleError extends Data.TaggedError("LazyModuleError")<{
  readonly module: string
  readonly cause: unknown
}> {}

/**
 * Load a local module when an Effect first needs it. Its types come from `load`, so pass an
 * `import()` of a literal path. The page keeps a loaded module until it closes.
 */
export const lazy = <A>(name: string, load: () => Promise<A>): Effect.Effect<A, LazyModuleError> =>
  Effect.tryPromise({
    try: load,
    catch: (cause) => new LazyModuleError({ module: name, cause }),
  })
