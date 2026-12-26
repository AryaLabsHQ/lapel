import { make as action } from "./action.ts"
import { make as binding } from "./binding.ts"
export const Action = { make: action }
export const Binding = { make: binding }
export * as Extension from "./extension.ts"
export * as Resource from "./resource.ts"
