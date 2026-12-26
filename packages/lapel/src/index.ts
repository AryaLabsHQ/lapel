import { make as action, local } from "./action.ts"
import { make as binding, resolve } from "./binding.ts"
export const Action = { make: action, local }
export const Binding = { make: binding, resolve }
export * as Extension from "./extension.ts"
export * as Resource from "./resource.ts"
