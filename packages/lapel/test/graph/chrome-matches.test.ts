import { expect, test } from "bun:test"
import {
  hostsCover,
  matchesPage,
  validHostPattern,
  validMatches,
  validMatchPattern,
} from "../../src/chrome/matches.ts"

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

test("patterns for every host or local files need a stated reason, and only those take one", () => {
  const named = "https://example.test/*"
  for (const broad of [
    "<all_urls>",
    "*://*/*",
    "http://*/*",
    "https://*/docs/*",
    "file:///*",
    "file:///home/*.json",
  ]) {
    for (const matches of [[broad], [named, broad]]) {
      expect(validMatches(matches, "Reads any page")).toBe(true)
      for (const reason of [undefined, "", "  ", true, 1]) {
        expect(validMatches(matches, reason)).toBe(false)
      }
    }
    // A host permission never takes a broad pattern.
    expect(validHostPattern(broad)).toBe(false)
  }
  for (const reason of ["Reads any page", ""]) {
    expect(validMatches([named], reason)).toBe(false)
  }
  for (const pattern of [
    "<all_urls>/",
    "ALL_URLS",
    "file://host/*",
    "file:/*",
    "file://",
    "ftp://*/*",
    "chrome://*/*",
    "data:*",
    "https://*",
    "https://*:443/*",
    "*://*:*/*",
    "https://**/*",
    "https://*/*#section",
    "file:///a b",
  ]) {
    expect(validMatches([pattern], "Reads any page")).toBe(false)
  }
})

// The HTTP, HTTPS and file rows agree with content script injection in Chromium 161.
test.each([
  [
    "<all_urls>",
    ["http://a.test/", "https://a.test:8443/x?y", "http://127.0.0.1/", "file:///tmp/a.json"],
    [
      "chrome://newtab/",
      "chrome-extension://abc/popup.html",
      "about:blank",
      "data:text/html,x",
      "ftp://a.test/",
      "blob:https://a.test/1",
      "view-source:https://a.test/",
    ],
  ],
  [
    "*://*/*",
    ["http://a.test/", "https://b.test:8443/x"],
    ["file:///tmp/a.json", "ws://a.test/", "chrome://settings/"],
  ],
  ["http://*/*", ["http://a.test/"], ["https://a.test/", "file:///a"]],
  ["https://*/*", ["https://a.test/"], ["http://a.test/", "file:///a"]],
  ["file:///*", ["file:///a", "file:///a/b.json?q#f"], ["http://a.test/", "https://a.test/a"]],
  [
    "file:///*/sub/*",
    ["file:///home/sub/a.json", "file:///a/b/sub/"],
    ["file:///sub/a", "file:///home/subway/a"],
  ],
  ["file:///*.json", ["file:///a/b.json"], ["file:///a/b.jsonl"]],
  [
    "https://*.example.test/*",
    ["https://example.test/", "https://a.b.example.test/"],
    ["https://badexample.test/", "https://example.test.evil.test/", "http://example.test/"],
  ],
  [
    "https://EXAMPLE.test/*",
    ["https://example.TEST/", "https://example.test:8443/", "https://user@example.test/"],
    ["https://a.example.test/", "https://evil.test/https://example.test/"],
  ],
  ["http://localhost/*", ["http://localhost:3000/x"], ["http://127.0.0.1/"]],
  [
    "https://*/docs/*",
    ["https://a.test/docs", "https://b.test/docs/", "https://b.test/docs/a?q=1"],
    ["https://a.test/docs?q=1", "https://a.test/docsx", "https://a.test/x/docs/"],
  ],
  [
    "https://example.test/a*c",
    ["https://example.test/ac", "https://example.test/abbbc", "https://example.test/abc?d=c"],
    ["https://example.test/abc?d", "https://example.test/a"],
  ],
  [
    "https://example.test/p?id=*",
    ["https://example.test/p?id=3", "https://example.test/p?id=#f"],
    ["https://example.test/p", "https://example.test/pXid=3"],
  ],
  [
    "https://example.test/Case",
    ["https://example.test/Case#top"],
    ["https://example.test/case", "https://example.test/Case/", "https://example.test/Case?"],
  ],
  // Chrome ignores the trailing dot of a fully qualified host.
  ["https://example.test/*", ["https://example.test./"], []],
])("%s matches the pages Chrome injects into", (pattern, inside, outside) => {
  const verdicts = (urls: readonly string[]) =>
    urls.map((url) => [url, matchesPage([pattern], new URL(url))])
  expect(verdicts(inside)).toEqual(inside.map((url) => [url, true]))
  expect(verdicts(outside)).toEqual(outside.map((url) => [url, false]))
})

test.each([
  ["https://example.test/*", ["https://example.test/*"], true],
  // Chrome ignores the path of a host permission.
  ["https://example.test/docs/*", ["https://example.test/other/*"], true],
  ["https://app.example.test/*", ["https://*.example.test/*"], true],
  ["https://*.app.example.test/*", ["https://*.example.test/*"], true],
  ["https://example.test/*", ["https://*.example.test/*"], true],
  ["*://example.test/*", ["http://example.test/*", "https://example.test/*"], true],
  ["*://example.test/*", ["https://example.test/*"], false],
  ["https://example.test/*", ["*://example.test/*"], true],
  ["http://example.test/*", ["https://example.test/*"], false],
  ["https://*.example.test/*", ["https://example.test/*"], false],
  ["https://notexample.test/*", ["https://*.example.test/*"], false],
  ["https://example.test/*", ["https://app.example.test/*"], false],
  ["https://example.test/*", [], false],
  ["<all_urls>", ["*://*.example.test/*"], false],
])("host permissions reach %s through %j: %p", (pattern, hosts, covered) => {
  expect(hostsCover(hosts, pattern)).toBe(covered)
})
