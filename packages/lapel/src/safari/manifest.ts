export interface SafariFields {
  readonly minimum_chrome_version?: never
  readonly background?: {
    readonly scripts: readonly ["worker.js"]
    readonly persistent: false
    readonly service_worker?: never
    readonly type?: never
  }
  readonly browser_specific_settings: {
    readonly gecko?: never
    readonly safari: { readonly strict_min_version: "27.0" }
  }
}

export function safariFields(background: boolean): SafariFields {
  return {
    browser_specific_settings: { safari: { strict_min_version: "27.0" } },
    ...(background && { background: { scripts: ["worker.js"], persistent: false } }),
  }
}
