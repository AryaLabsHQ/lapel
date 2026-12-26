export interface ChromeFields {
  readonly browser_specific_settings?: never
  readonly minimum_chrome_version: "106"
  readonly background?: {
    readonly service_worker: "worker.js"
    readonly type: "module"
    readonly scripts?: never
  }
}

export function chromeFields(background: boolean): ChromeFields {
  return {
    minimum_chrome_version: "106",
    ...(background && { background: { service_worker: "worker.js", type: "module" } }),
  }
}
