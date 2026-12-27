// Lapel only accepts named HTTP(S) hosts. A scheme wildcard covers both.
const pattern =
  /^(?:https?|\*):\/\/(\*\.)?([a-zA-Z0-9.-]+)(\/(?:[a-zA-Z0-9_.~!$&'()*+,;=:@/?-]|%[\da-fA-F]{2})*)$/
const label = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/

function matchPath(value: unknown) {
  if (typeof value !== "string") return
  const [, wildcard, host, path] = pattern.exec(value) ?? []
  if (!host || host.length > 253 || !host.split(".").every((part) => label.test(part))) return
  if (!host.includes(".") && host.toLowerCase() !== "localhost") return
  if (wildcard && (!host.includes(".") || /^[\d.]+$/.test(host))) return
  // Reject invalid hosts and numeric aliases that the URL parser silently
  // reinterprets, such as 127.1, octal components or hexadecimal addresses.
  try {
    if (new URL(`https://${host}`).hostname === host.toLowerCase()) return path
  } catch {
    return
  }
}

export function validMatchPattern(value: unknown): value is string {
  return matchPath(value) !== undefined
}

export function validMatches(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || !value.length) return false
  const unique = new Set(value)
  return unique.size === value.length && [...unique].every(validMatchPattern)
}

// Chrome ignores the path of a host permission. Never imply a narrower grant.
export function validHostPattern(value: unknown): value is string {
  return matchPath(value) === "/*"
}
