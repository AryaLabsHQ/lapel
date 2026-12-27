import * as Chrome from "@lapeljs/core/chrome"

export const Invalid = Chrome.Worker("Invalid", { entry: import.meta.url })
// @ts-expect-error JavaScript may provide a callback in place of an Effect.
export default Invalid.implement(async () => {})
