import { expect, test } from "bun:test"
import * as Chrome from "@lapeljs/core/chrome"
import { Fixture, BrowserTest as Test } from "@lapeljs/core/testing"
import { Effect, Schema } from "effect"
import { BrowserStep } from "../../src/testing/protocol.ts"
import { runScenario } from "../../src/testing/session.ts"

const origin = "https://fixture.test"
const loopback = "http://127.0.0.1:17381"
const service = { url: `${loopback}/rpc`, method: "POST", json: { state: "private-only" } } as const
const route = { url: `${origin}/entries`, json: [{ count: 42 }] }
const article: Fixture.Page = {
  url: `${origin}/article`,
  html: "<main>Example</main>",
  responses: [route],
  viewport: { width: 320, height: 480 },
  media: { colorScheme: "light" },
  time: 1500,
}
const previous = { sha256: "a".repeat(64) }
const uses = {
  page: Test.Page,
  storage: Test.Storage,
  extension: Test.Extension,
  network: Fixture.Network,
}
const target = Chrome.Popup("Panel", { entry: "./popup.ts", title: "Panel" })
const installation = { network: "offline", origins: [origin, loopback] } as const

test("composed setup runs only in the case and leaves the upgrade trigger with the scenario", async () => {
  const fixture = Fixture.compose(
    { origins: [origin], storage: { pending: ["private-only"] } },
    { origins: [loopback, origin], services: [service], storage: { paused: true } },
    { previous },
  )
  expect(fixture.installation).toEqual({ ...installation, previous })
  const item = Test.scenario("Upgrade", {
    target,
    uses,
    installation: fixture.installation,
    run: (api) =>
      Effect.gen(function* () {
        yield* fixture.setup(api)
        yield* api.extension.upgrade()
        yield* api.extension.expectSameId()
        const doc = yield* api.page.open(article)
        yield* doc.fetch(route.url)
        yield* doc.viewport({ width: 800, height: 480 })
        yield* doc.media({ reducedMotion: "reduce" })
        yield* doc.time(3000)
        yield* api.network.service({ ...service, status: 503 })
        yield* api.network.service({ method: service.method, url: service.url, unavailable: true })
      }),
  })
  expect(JSON.stringify(item)).not.toContain("private-only")
  const sent: BrowserStep[] = []
  await Effect.runPromise(
    runScenario(item, (step) =>
      Effect.sync(() => {
        sent.push(step)
      }),
    ),
  )
  expect(sent).toEqual([
    { op: "extension.installPrevious" },
    { op: "fixture.service", route: service },
    { op: "storage.seed", values: { pending: ["private-only"], paused: true } },
    { op: "extension.upgrade" },
    { op: "extension.expectSameId" },
    { op: "page.open", ...article },
    { op: "page.fetch", url: route.url },
    { op: "page.viewport", viewport: { width: 800, height: 480 } },
    { op: "page.media", media: { reducedMotion: "reduce" } },
    { op: "page.time", time: 3000 },
    { op: "fixture.service", route: { ...service, status: 503 } },
    {
      op: "fixture.service",
      route: { method: service.method, url: service.url, unavailable: true },
    },
  ])
})

test("setup rejects conflicting fixtures and missing capabilities before installing", async () => {
  const first = { origins: [loopback], services: [service] }
  for (const compose of [
    () => Fixture.compose(first, first),
    () => Fixture.compose({ storage: { key: Infinity } }),
    () => Fixture.compose({ storage: { "": true } }),
    () => Fixture.compose({ previous }, { previous }),
    () => Fixture.compose({ services: [service] }),
    () => Fixture.compose({ storage: { key: true } }, { storage: { key: false } }),
    () => Fixture.compose({ origins: ["https://*.test"] }),
  ])
    expect(compose).toThrow(/^Invalid offline /)
  const result = await Effect.runPromise(Effect.flip(Fixture.compose(first).setup({})))
  expect(result.reason).toBe("InvalidStep")
  expect(JSON.stringify(result)).not.toContain("private-only")
})

test("history retires a handle on commit and on an ambiguous navigation failure", async () => {
  const item = Test.scenario("Navigation", {
    target,
    installation,
    uses,
    run: ({ page, network }) =>
      Effect.gen(function* () {
        const doc = yield* page.open(article)
        const next = { kind: "pushState", url: `${origin}/next` } as const
        for (const invalid of [
          doc.fetch(`${loopback}/rpc`),
          doc.history({ ...next, url: `${loopback}/next` }),
          doc.history({ ...next, url: "https://private-only@fixture.test/path" }),
          network.service({ ...service, url: "https://elsewhere.test/" }),
        ]) {
          const failure = yield* Effect.flip(invalid)
          expect(failure.reason).toBe("InvalidStep")
          expect(JSON.stringify(failure)).not.toContain("private-only")
        }
        const active = yield* doc.history({
          ...next,
          append: { selector: "main", html: "<a>New</a>" },
        })
        yield* active.expectActive()
        expect((yield* Effect.flip(doc.fetch(route.url))).reason).toBe("StaleDocument")
        const failed = yield* Effect.flip(active.history({ kind: "back", url: article.url }))
        expect(failed.reason).toBe("DriverFailed")
        expect(JSON.stringify(failed)).not.toContain("private-only")
        expect((yield* Effect.flip(active.time(1))).reason).toBe("StaleDocument")
      }),
  })
  const sent: string[] = []
  await Effect.runPromise(
    runScenario(item, (step) => {
      sent.push(step.op)
      return step.op === "page.history" && step.kind === "back"
        ? Effect.fail("private-only")
        : Effect.void
    }),
  )
  expect(sent).toEqual(["page.open", "page.history", "page.expectActive", "page.history"])
})

test("going back restores the origin that the earlier page's operations are checked against", async () => {
  const grant = { name: "notifications", state: "granted" } as const
  const next = { kind: "pushState", url: `${origin}/next` } as const
  const item = Test.scenario("Back", {
    target,
    installation,
    uses,
    run: ({ page }) =>
      Effect.gen(function* () {
        const first = yield* page.open(article)
        const local = { url: `${loopback}/example`, html: "Local" }
        const second = yield* page.navigate(local)
        // Only the current page can go back.
        expect((yield* Effect.flip(first.back())).reason).toBe("StaleDocument")
        yield* second.back()
        yield* first.fetch(route.url)
        yield* first.permission(grant)
        expect((yield* Effect.flip(first.fetch(`${loopback}/rpc`))).reason).toBe("InvalidStep")
        expect((yield* Effect.flip(second.fetch(route.url))).reason).toBe("StaleDocument")
        const moved = yield* first.history(next)
        yield* moved.fetch(route.url)
        // The same holds for a page that changed its own history.
        const third = yield* page.navigate(local)
        expect((yield* Effect.flip(third.permission(grant))).reason).toBe("InvalidStep")
        yield* third.back()
        yield* moved.fetch(route.url)
        yield* moved.history({ ...next, url: `${origin}/last` })
      }),
  })
  const sent: string[] = []
  await Effect.runPromise(runScenario(item, (step) => Effect.sync(() => void sent.push(step.op))))
  expect(sent).toEqual([
    "page.open",
    "page.navigate",
    "page.back",
    "page.fetch",
    "page.permission",
    "page.history",
    "page.fetch",
    "page.navigate",
    "page.back",
    "page.fetch",
    "page.history",
  ])
})

test("only declared worker routes and HTTPS page permissions reach the driver", async () => {
  const post = { method: service.method, url: service.url }
  const grant = { name: "notifications", state: "granted" } as const
  const item = Test.scenario("Stall", {
    target,
    installation,
    uses,
    run: ({ page, network }) =>
      Effect.gen(function* () {
        const local = yield* page.open({ url: `${loopback}/example`, html: "Local" })
        expect((yield* Effect.flip(local.permission(grant))).reason).toBe("InvalidStep")
        const active = yield* page.navigate(article)
        expect((yield* Effect.flip(local.permission(grant))).reason).toBe("StaleDocument")
        yield* active.permission(grant)
        yield* active.permission({ ...grant, state: "denied" })
        yield* network.service({ ...post, stall: true })
        const outside = yield* Effect.flip(
          network.expectPending({ ...post, url: "https://absent.test/status" }),
        )
        expect(outside.reason).toBe("InvalidStep")
        const failed = yield* Effect.flip(network.expectPending(post))
        expect(failed.reason).toBe("DriverFailed")
        expect(JSON.stringify(failed)).not.toContain(post.url)
      }),
  })
  const sent: BrowserStep[] = []
  await Effect.runPromise(
    runScenario(item, (step) => {
      sent.push(step)
      return step.op === "fixture.expectPending" ? Effect.fail(step.route.url) : Effect.void
    }),
  )
  expect(sent.slice(2)).toEqual([
    { op: "page.permission", permission: grant },
    { op: "page.permission", permission: { ...grant, state: "denied" } },
    { op: "fixture.service", route: { ...post, stall: true } },
    { op: "fixture.expectPending", route: post },
  ])
})

test("strict IPC rejects redirects, ambiguous replies, noncanonical routes and legacy fixture input", () => {
  const decode = Schema.decodeUnknownOption(BrowserStep, { onExcessProperty: "error" })
  for (const invalid of [
    { op: "fixture.service", route: { ...service, method: "*" } },
    { op: "fixture.service", route: { ...service, status: 302 } },
    { op: "fixture.service", route: { ...service, stall: true } },
    {
      op: "fixture.service",
      route: { method: "GET", url: service.url, stall: true, unavailable: true },
    },
    { op: "fixture.expectPending", route: service },
    { op: "page.open", ...article, responses: [{ url: route.url, stall: true }] },
    { op: "page.permission", permission: { name: "camera", state: "granted" } },
    { op: "page.permission", permission: { name: "notifications", state: "prompt" } },
    { op: "page.permission", permission: { name: "notifications", state: "granted", origin } },
    { op: "fixture.service", route: { ...service, unavailable: true } },
    { op: "fixture.service", route: { ...service, url: "http://127.1/rpc" } },
    { op: "fixture.service", route: { ...service, url: "http://127.0.0.1/*" } },
    { op: "fixture.service", route: { ...service, headers: { token: "private-only" } } },
    { op: "page.open", html: "Example", viewport: { width: 320, height: 480 } },
    { op: "page.open", ...article, fragment: "#arbitrary" },
    { op: "page.open", ...article, responses: [{ ...route, unavailable: true }] },
    { op: "page.open", ...article, responses: [{ ...route, status: 204 }] },
    { op: "page.history", kind: "hash", url: "javascript:void(0)" },
    { op: "page.media", media: {} },
    { op: "page.viewport", viewport: { width: 0, height: 32768 } },
    { op: "page.time", time: -1 },
    { op: "page.time", time: Infinity },
  ])
    expect(decode(invalid)._tag).toBe("None")
  expect(() =>
    Test.scenario("Legacy", { target, uses: { network: Fixture.Network }, run: () => Effect.void }),
  ).toThrow("Invalid browser scenario")
})
