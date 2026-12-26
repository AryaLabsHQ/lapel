import type { DataCollection } from "./firefox/manifest.ts"

interface FirefoxOptions {
  readonly id: string
  readonly dataCollection?: DataCollection
}

export const chromeTarget = () => ({ name: "chrome" }) as const

export const firefoxTarget = (options: FirefoxOptions) => ({ ...options, name: "firefox" }) as const

export type Target = ReturnType<typeof chromeTarget | typeof firefoxTarget>
export type TargetName = Target["name"]
