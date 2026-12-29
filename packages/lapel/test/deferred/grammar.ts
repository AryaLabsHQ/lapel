/** Stands in for a large set of grammars that a page shouldn't carry. */
const keywords = ["const", "return", "synchronized"]

export function tokens(code: string) {
  const pattern = new RegExp(`\\b(?:${keywords.join("|")})\\b|"[^"]*"`, "g")
  return [...code.matchAll(pattern)].map(({ 0: text, index }) => ({
    from: index,
    to: index + text.length,
    kind: text.startsWith('"') ? ("string" as const) : ("keyword" as const),
  }))
}
