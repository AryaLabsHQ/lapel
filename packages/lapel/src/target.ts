import type { DataCollection } from "./firefox/manifest.ts"

interface FirefoxOptions {
  readonly id: string
  readonly dataCollection?: DataCollection
}

export const chromeTarget = () => ({ name: "chrome" }) as const

export const firefoxTarget = (options: FirefoxOptions) => ({ ...options, name: "firefox" }) as const

export const safariTarget = () => ({ name: "safari" }) as const

export type Target = ReturnType<typeof chromeTarget | typeof firefoxTarget | typeof safariTarget>
export type TargetName = Target["name"]

export const targetNames = ["chrome", "firefox", "safari"] as const satisfies readonly TargetName[]

export const targetLabels = {
  chrome: "Chrome",
  firefox: "Firefox",
  safari: "Safari",
} satisfies Record<TargetName, string>

export function isTargetName(value: unknown): value is TargetName {
  return typeof value === "string" && Object.hasOwn(targetLabels, value)
}
