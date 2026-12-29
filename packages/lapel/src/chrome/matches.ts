// Lapel accepts named HTTP(S) hosts by default. A scheme wildcard covers both.
const chars = String.raw`(?:[a-zA-Z0-9_.~!$&'()*+,;=:@/?-]|%[\da-fA-F]{2})*`
const pattern = new RegExp(String.raw`^(?:https?|\*):\/\/(\*\.)?([a-zA-Z0-9.-]+)(\/${chars})$`)
const broad = new RegExp(String.raw`^(?:(?:https?|\*):\/\/\*|file:\/\/)\/${chars}$`)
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

/** Patterns without a named host: every site, one scheme's sites or local files. */
export function isBroadPattern(value: unknown): value is string {
  return typeof value === "string" && (value === "<all_urls>" || broad.test(value))
}

export function validMatchPattern(value: unknown): value is string {
  return matchPath(value) !== undefined
}

/** A broad pattern needs a stated reason, and a reason needs a broad pattern to explain. */
export function validMatches(value: unknown, broadAccess?: unknown): value is readonly string[] {
  if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length) return false
  const wide = value.filter(isBroadPattern)
  if (wide.length + value.filter(validMatchPattern).length !== value.length) return false
  return wide.length
    ? typeof broadAccess === "string" && !!broadAccess.trim()
    : broadAccess === undefined
}

// Chrome ignores the path of a host permission. Never imply a narrower grant.
export function validHostPattern(value: unknown): value is string {
  return matchPath(value) === "/*"
}

// Match the path and query, excluding the fragment. Only '*' is special.
function matchesPath(pattern: string, path: string) {
  // Chrome also injects /guide/* on /guide. The comparison includes the
  // query, so this exception does not apply to /guide?query or /guidebook.
  if (pattern === `${path}/*`) return true
  const parts = pattern.split("*")
  if (parts.length === 1) return pattern === path
  const first = parts.shift() ?? ""
  const last = parts.pop() ?? ""
  if (!path.startsWith(first) || !path.endsWith(last)) return false
  let offset = first.length
  for (const part of parts) {
    const start = path.indexOf(part, offset)
    if (start < 0) return false
    offset = start + part.length
  }
  return offset <= path.length - last.length
}

/** Reproduce the browser's decision to inject, so a sender must be on a declared page. */
export function matchesPage(patterns: readonly string[], page: URL) {
  if (!["http:", "https:", "file:"].includes(page.protocol)) return false
  // URL.search drops the '?' of an empty query. Chrome keeps it when matching.
  const search = page.search || (page.href.split("#", 1)[0]?.endsWith("?") ? "?" : "")
  // Chrome treats a fully qualified host such as example.test. as the same host.
  const hostname = page.hostname.replace(/\.$/, "")
  return patterns.some((pattern) => {
    if (pattern === "<all_urls>") return true
    const scheme = pattern.indexOf("://")
    const slash = pattern.indexOf("/", scheme + 3)
    // A scheme wildcard covers HTTP and HTTPS. Local files need their own pattern.
    if (pattern[0] === "*") {
      if (page.protocol === "file:") return false
    } else if (pattern.slice(0, scheme + 1) !== page.protocol) return false
    const host = pattern.slice(scheme + 3, slash).toLowerCase()
    if (host.startsWith("*.")) {
      if (hostname !== host.slice(2) && !hostname.endsWith(host.slice(1))) return false
    } else if (host !== "*" && hostname !== host) return false
    return matchesPath(pattern.slice(slash), page.pathname + search)
  })
}

/** Whether host permissions reach every page of a pattern. Chrome ignores a permission's path. */
export function hostsCover(hosts: readonly string[], pattern: string) {
  const parse = (value: string) => {
    const [scheme = "", rest = ""] = value.split("://")
    const host = rest.slice(0, rest.indexOf("/")).toLowerCase()
    return { schemes: scheme === "*" ? ["http", "https"] : [scheme], host }
  }
  if (isBroadPattern(pattern)) return false
  const page = parse(pattern)
  const granted = hosts.map(parse)
  return page.schemes.every((scheme) =>
    granted.some(({ schemes, host }) => {
      if (!schemes.includes(scheme)) return false
      if (host === page.host) return true
      return (
        host.startsWith("*.") && (page.host === host.slice(2) || page.host.endsWith(host.slice(1)))
      )
    }),
  )
}
