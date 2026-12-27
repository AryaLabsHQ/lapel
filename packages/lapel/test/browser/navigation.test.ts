import { afterEach, expect, test, vi } from "bun:test"
import { Effect, Stream } from "effect"
import { startContent } from "../../src/browser/startup.ts"
import { type ContentContext, context, navigation } from "../../src/chrome/navigation.ts"
import { ChromeContentScript } from "../../src/chrome/script.ts"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// Script-created DOM events cannot represent a trusted browser navigation.
function events() {
  const listeners = new Map<string, Set<(event: object) => void>>()
  return {
    addEventListener(
      name: string,
      listener: (event: object) => void,
      { signal }: AddEventListenerOptions,
    ) {
      const group = listeners.get(name) ?? new Set()
      group.add(listener)
      listeners.set(name, group)
      signal?.addEventListener("abort", () => group.delete(listener))
    },
    emit(name: string, details: object = {}) {
      for (const listener of listeners.get(name) ?? [])
        listener({ type: name, isTrusted: true, ...details })
    },
    count: () => Array.from(listeners.values()).reduce((n, group) => n + group.size, 0),
  }
}

const first = "https://example.test/first"
const second = "https://example.test/second"
const third = "https://example.test/third"

function page(
  options: {
    legacy?: boolean
    stream?: boolean
    private?: boolean
    fail?: "intent" | "before"
  } = {},
) {
  vi.useFakeTimers()
  const location = { href: first }
  const target = events()
  const history = events()
  const runtime = { id: "extension" }
  vi.stubGlobal("chrome", { runtime, extension: { inIncognitoContext: !!options.private } })
  vi.stubGlobal("window", {
    ...target,
    navigation: options.legacy ? undefined : history,
    location,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  })
  const changes: string[] = []
  const intents: string[] = []
  const urls: string[] = []
  let client: ContentContext | undefined
  const reader = ChromeContentScript("Reader", {
    entry: "./reader.ts",
    injection: "automatic",
    world: "isolated",
    matches: ["https://example.test/*"],
    runAt: "document_start",
  }).implement({
    uses: { context, navigation },
    run: (api) =>
      Effect.gen(function* () {
        client = api.context
        yield* Effect.addFinalizer(() => Effect.sync(() => changes.push("closed")))
        yield* api.navigation.watch({
          intent: (url) => {
            intents.push(`${location.href} to ${url}`)
            if (options.fail === "intent") throw new Error("snapshot failed")
          },
          before: (url) => {
            changes.push(`before ${url} at ${location.href}`)
            if (options.fail === "before") throw new Error("pause failed")
          },
          after: (url) => changes.push(`after ${url}`),
        })
        if (options.stream) {
          yield* Effect.forkScoped(
            Stream.runForEach(api.navigation.urls, (url) => Effect.sync(() => urls.push(url))),
            { startImmediately: true },
          )
        }
      }),
  })
  startContent(
    reader.setup([
      { id: "Reader/start", kind: "start", bindings: ["Navigation", "ContentContext"] },
    ]),
  )
  if (!client) throw new Error("Content setup did not run")
  const navigate = (url: string, trusted = true) => {
    const controller = new AbortController()
    history.emit("navigate", {
      destination: { url, sameDocument: true },
      downloadRequest: null,
      signal: controller.signal,
      isTrusted: trusted,
    })
    return controller
  }
  return { target, history, navigate, runtime, changes, intents, urls, location, client }
}

test("navigation marks the old document immediately but only reports committed URLs in a later task", async () => {
  const { navigate, changes, location, history, target } = page()
  navigate(second, false)
  navigate(first)
  expect(changes).toEqual([])
  navigate(second)
  expect(changes).toEqual([`before ${second} at ${first}`])
  vi.advanceTimersByTime(1)
  expect(changes).toHaveLength(1)
  history.emit("currententrychange")
  location.href = third
  target.emit("popstate")
  await Promise.resolve()
  expect(changes).toHaveLength(1)
  vi.advanceTimersByTime(1)
  expect(changes).toEqual([`before ${second} at ${first}`, `after ${third}`])
  history.emit("currententrychange")
  vi.advanceTimersByTime(1)
  expect(changes).toHaveLength(2)
})

test("a canceled move restores the old reader without publishing a speculative URL", () => {
  const { navigate, changes } = page()
  const attempt = navigate(second)
  vi.advanceTimersByTime(1)
  attempt.abort()
  vi.advanceTimersByTime(1)
  expect(changes).toEqual([`before ${second} at ${first}`, `after ${first}`])
})

test("a successful redirect to the original URL resumes only after trusted completion", () => {
  const { navigate, changes, history } = page()
  navigate(second)
  history.emit("currententrychange")
  history.emit("navigatesuccess", { isTrusted: false })
  vi.advanceTimersByTime(1)
  expect(changes).toEqual([`before ${second} at ${first}`])
  history.emit("navigatesuccess")
  vi.advanceTimersByTime(1)
  expect(changes).toEqual([`before ${second} at ${first}`, `after ${first}`])
})

test("a snapshot defect surfaces once and cannot cancel the commit check", () => {
  const { navigate, changes, intents, location } = page({ fail: "intent" })
  expect(() => navigate(second)).toThrow("snapshot failed")
  location.href = second
  vi.advanceTimersByTime(1)
  expect(intents).toEqual([`${first} to ${second}`])
  expect(changes).toEqual([`after ${second}`])
})

test("an observed change still resumes after a pause defect", () => {
  const { changes, history, location } = page({ fail: "before" })
  location.href = second
  expect(() => history.emit("currententrychange")).toThrow("pause failed")
  vi.advanceTimersByTime(1)
  expect(changes).toEqual([`before ${second} at ${second}`, `after ${second}`])
})

test("polling reports a pause defect without losing the deferred resume", () => {
  const { changes, location } = page({ legacy: true, fail: "before" })
  location.href = second
  expect(() => vi.advanceTimersByTime(1002)).toThrow("pause failed")
  vi.advanceTimersByTime(2)
  expect(changes).toEqual([`before ${second} at ${second}`, `after ${second}`])
})

test("a state-only update cannot release a slow same-document navigation", () => {
  const { navigate, changes, history, location } = page()
  navigate(second)
  history.emit("currententrychange")
  vi.advanceTimersByTime(10_000)
  expect(changes).toEqual([`before ${second} at ${first}`])
  location.href = second
  history.emit("currententrychange")
  vi.advanceTimersByTime(1)
  expect(changes).toEqual([`before ${second} at ${first}`, `after ${second}`])
})

test("a cross-document link only pauses on interception and snapshots the old URL once", () => {
  const { history, location, changes, intents } = page()
  const event = {
    destination: { url: second, sameDocument: false },
    signal: new AbortController().signal,
  }
  history.emit("navigate", { ...event, downloadRequest: "" })
  history.emit("navigate", { ...event, downloadRequest: "file" })
  expect(intents).toEqual([])
  history.emit("navigate", { ...event, downloadRequest: null })
  vi.advanceTimersByTime(30_000)
  expect(changes).toEqual([])
  expect(intents).toEqual([`${first} to ${second}`])
  location.href = second
  history.emit("currententrychange")
  expect(changes).toEqual([`before ${second} at ${second}`])
  vi.advanceTimersByTime(1)
  expect(changes).toEqual([`before ${second} at ${second}`, `after ${second}`])
  expect(intents).toHaveLength(1)
})

test("superseded moves deliver only the final page and ignore a late abort", () => {
  const { changes, navigate, history, location } = page()
  const firstMove = navigate(second)
  location.href = second
  history.emit("currententrychange")
  navigate(third)
  location.href = third
  history.emit("currententrychange")
  vi.advanceTimersByTime(1)
  firstMove.abort()
  vi.advanceTimersByTime(1)
  expect(changes).toEqual([
    `before ${second} at ${first}`,
    `before ${third} at ${second}`,
    `after ${third}`,
  ])
})

test("restoring a frozen page resumes the reader that saw the outgoing navigation", () => {
  const { changes, navigate, target } = page()
  navigate(second)
  target.emit("pagehide", { persisted: true })
  target.emit("pageshow", { persisted: true })
  vi.advanceTimersByTime(1)
  expect(changes).toEqual([`before ${second} at ${first}`, `after ${first}`])
})

test("without the Navigation API, detect history edits, hash changes and traversal", () => {
  const { changes, location, target, intents } = page({ legacy: true })
  location.href = second
  vi.advanceTimersByTime(1002)
  expect(intents).toEqual([`${second} to ${second}`])
  location.href = `${second}#post`
  target.emit("hashchange")
  vi.advanceTimersByTime(1)
  location.href = first
  target.emit("popstate")
  vi.advanceTimersByTime(1)
  expect(changes.filter((value) => value.startsWith("after"))).toEqual([
    `after ${second}`,
    `after ${second}#post`,
    `after ${first}`,
  ])
  target.emit("pagehide")
  expect(vi.getTimerCount()).toBe(0)
})

test("checking context on a callback revokes all scoped work before the next poll", () => {
  const { navigate, changes, history, runtime, target, client } = page({ private: true })
  expect(client.incognito).toBe(true)
  expect(client.active()).toBe(true)
  navigate(second)
  Object.defineProperty(runtime, "id", {
    get() {
      throw new Error("revoked")
    },
  })
  expect(client.active()).toBe(false)
  expect(client.active()).toBe(false)
  expect(changes).toEqual([`before ${second} at ${first}`, "closed"])
  expect(target.count() + history.count()).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})

test("a queued check observes context loss before delivering a committed URL", () => {
  const { navigate, runtime, location, changes, client } = page()
  expect(client.incognito).toBe(false)
  navigate(second)
  location.href = second
  runtime.id = ""
  vi.advanceTimersByTime(1)
  expect(changes).toEqual([`before ${second} at ${first}`, "closed"])
  expect(vi.getTimerCount()).toBe(0)
})

test("the URL stream begins with the current page and suppresses cancellation and duplicate events", async () => {
  const { urls, navigate, location, history, target } = page({ stream: true })
  await vi.advanceTimersByTimeAsync(1)
  expect(urls).toEqual([first])
  navigate(second).abort()
  await vi.advanceTimersByTimeAsync(1)
  expect(urls).toEqual([first])
  location.href = third
  history.emit("currententrychange")
  target.emit("hashchange")
  await vi.advanceTimersByTimeAsync(1)
  expect(urls).toEqual([first, third])
  target.emit("pagehide")
  await vi.advanceTimersByTimeAsync(1)
  expect(target.count() + history.count()).toBe(0)
})
