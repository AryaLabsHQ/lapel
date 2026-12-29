/** Which of a record's page sessions a script uses. Unused engines stay out of its bundle. */

declare global {
  // The builder sets both from a script's plan. Without a plan they're undefined and the engines stay.
  var __LAPEL_DOCUMENTS__: boolean | undefined
  var __LAPEL_PREFERENCES__: boolean | "read" | undefined
}

// Authors choose IDs from letters, digits, dashes and underscores, so only Lapel's can hold a dot.
const documents = "Storage.document/"
export const documentId = (id: string) => documents + id
const isDocument = (id: string) => id.startsWith(documents)

// A composed binding can't hold a dot. No author's own ID starts with a record's type and has
// this exact shape.
const preferences = "preferences"
const readOnly = "read"
export const preferencesId = (record: string) => `${record}/${preferences}`
export const preferencesReadId = (record: string) => `${preferencesId(record)}/${readOnly}`
const isPreferences = (id: string, ...rest: readonly string[]) => {
  const [type, name, ...parts] = id.split("/")
  return type === "StorageRecord" && !!name && parts.join("/") === [preferences, ...rest].join("/")
}

/** Constants for the bundle of a script that was planned with these bindings. */
export const sessionDefines = (bindings: readonly string[]) => ({
  "globalThis.__LAPEL_DOCUMENTS__": String(bindings.some(isDocument)),
  "globalThis.__LAPEL_PREFERENCES__": String(
    bindings.some((id) => isPreferences(id)) ||
      (bindings.some((id) => isPreferences(id, readOnly)) && JSON.stringify(readOnly)),
  ),
})

/** Fail before the first edit rather than lose it. */
export const absent = (): never => {
  throw new Error("This script was built without the storage session it uses. Build it again.")
}
