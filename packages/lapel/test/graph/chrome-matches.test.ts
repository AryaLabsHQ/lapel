import { expect, test } from "bun:test"
import { validHostPattern, validMatches, validMatchPattern } from "../../src/chrome/matches.ts"

test("script matches must be a dense, nonempty list of distinct patterns", () => {
  const host = "https://example.test/*"
  expect(validMatches([host, "https://news.test/articles/*"])).toBe(true)
  for (const invalid of [[], new Array(1), [host, host], [host, "*://*/*"], host, null]) {
    expect(validMatches(invalid)).toBe(false)
  }
})

test("named hosts, subdomains and local development hosts are supported", () => {
  for (const pattern of [
    "https://example.test/*",
    "*://*.a-b.example.test/*",
    "http://localhost/*",
    "http://127.0.0.1/*",
    "https://xn--bcher-kva.example/*",
  ]) {
    expect(validMatchPattern(pattern)).toBe(true)
    expect(validHostPattern(pattern)).toBe(true)
  }
})

test("only script matches can restrict paths", () => {
  for (const path of ["/", "/foo*bar", "/users/*", "/articles/hello%20world?sort=*"]) {
    const pattern = `https://news.example${path}`
    expect(validMatchPattern(pattern)).toBe(true)
    expect(validHostPattern(pattern)).toBe(false)
  }
})

test("reject unsupported schemes, wildcard sites, credentials and malformed hosts or paths", () => {
  for (const pattern of [
    undefined,
    null,
    1,
    {},
    ["https://example.test/*"],
    "<all_urls>",
    "*://*/*",
    "https://*/page",
    "https://*.com/*",
    "https://*.localhost/*",
    "https://*.127.0.0.1/*",
    "file:///*",
    "ftp://example.test/*",
    "chrome://settings/*",
    "javascript:alert(1)",
    "https://user@example.test/*",
    "https://example.test:8080/*",
    "https://example.*/*",
    "https://*example.test/*",
    "https://a.*.example.test/*",
    "https://.example.test/*",
    "https://example..test/*",
    "https://example.test./*",
    "https://-example.test/*",
    "https://example-.test/*",
    "https://bad_host.test/*",
    `https://${"a".repeat(64)}.test/*`,
    "http://127.1/*",
    "http://0177.0.0.1/*",
    "http://999.0.0.1/*",
    "http://0x7f.0.0.1/*",
    "https://example.test",
    "https:///path",
    "https://example.test/a b",
    "https://example.test/\u0000",
    "https://example.test/*\n",
    "https://example.test/\\*",
    "https://example.test/*#section",
    "https://example.test/%ZZ",
  ]) {
    expect(validMatchPattern(pattern)).toBe(false)
    expect(validHostPattern(pattern)).toBe(false)
  }
})
