import { Effect } from "effect"
import { words } from "./count.ts"

/** Receives the page's clients, so its permissions are planned with the command. */
export const exportNote = <E>(
  text: string,
  save: (fields: { readonly exported: number }) => Effect.Effect<void, E>,
) => Effect.as(save({ exported: text.length }), `exported-by-lazy-module ${words(text)}`)
