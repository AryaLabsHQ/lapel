import { cp, mkdtemp, realpath, rm } from "node:fs/promises"
import { join } from "node:path"
import type { BrowserContext, CDPSession, Page } from "playwright"
import type { Scenario } from "../testing/benchmark.ts"
import { fixtureDocument } from "../testing/fixture-protocol.ts"
import {
  type Observer,
  type ObserverInput,
  type ObserverMessage,
  observerName,
  observeStartup,
} from "./benchmark-observer.ts"
import { guardChromeProfile } from "./browser-driver.ts"
import { scenarioPage } from "./benchmark-size.ts"
import { loaded } from "./chrome-profile.ts"
import { launchBrowser } from "./dev/browser.ts"
import { Diagnostic } from "./protocol.ts"
import { openToolbar, resetStorage, toolbarCommands } from "./test-chrome.ts"

export type Times = Readonly<Record<string, number>>

const readyLimit = 15_000
/** Let the extension's worker start, its storage listeners run and a page finish its later work. */
const quiet = { launched: 500, seeded: 200, opened: 200 }
const world = "lapel-benchmark"
const binding = "lapelBenchmarkReport"
const policy = "default-src 'none'; form-action 'none'; base-uri 'none'"
const blank = { html: "<title>Fixture</title>" }

/** Why an open gave no measurement. Only condition positions and check names, never page data. */
export class Unopened extends Error {
  constructor(
    readonly reason: "invalid" | "late" | "storage" | "timeout" | "unopened",
    readonly conditions: readonly string[] = [],
  ) {
    super(`Benchmark page ${reason}`)
  }
}

interface Channel {
  readonly send: CDPSession["send"]
  on(event: "Runtime.bindingCalled", listener: (event: Called) => void): void
}
type Called = {
  readonly name: string
  readonly payload: string
  readonly executionContextId: number
}

/** Hand the observer a shadow root that scripts cannot reach. */
async function openShadow(send: CDPSession["send"], contextId: number, token: number) {
  const { result } = await send("Runtime.evaluate", {
    contextId,
    expression: `${observerName}.host(${token})`,
  })
  if (!result.objectId) return
  const { node } = await send("DOM.describeNode", { objectId: result.objectId, depth: 1 })
  const root = node.shadowRoots?.find(({ shadowRootType }) => shadowRootType !== "user-agent")
  if (!root) {
    await send("Runtime.evaluate", { contextId, expression: `${observerName}.retry(${token})` })
    return
  }
  const { object } = await send("DOM.resolveNode", {
    backendNodeId: root.backendNodeId,
    executionContextId: contextId,
  })
  if (!object.objectId) return
  await send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    functionDeclaration: `function () { ${observerName}.adopt(${token}, this) }`,
  })
}

/** Install the observer ahead of the page's own scripts and wait for its times. */
async function startObserver({ send, on }: Channel, input: Omit<ObserverInput, "binding">) {
  const done = Promise.withResolvers<Times>()
  // The page can fail to open before anyone waits for its times.
  done.promise.catch(() => {})
  let context: number | undefined
  on("Runtime.bindingCalled", ({ name, payload, executionContextId }) => {
    if (name !== binding) return
    const message: ObserverMessage = JSON.parse(payload)
    switch (message.type) {
      case "installed":
        context = executionContextId
        if (message.late) done.reject(new Unopened("late"))
        break
      case "invalid":
        done.reject(new Unopened("invalid", [message.condition]))
        break
      case "closed":
        // The host can leave with its page. Then the wait for readiness ends by itself.
        void openShadow(send, executionContextId, message.host).catch(() => {})
        break
      case "done":
        done.resolve(message.times)
    }
  })
  // A popup is already loading. Queue everything at once instead of waiting for each reply.
  await Promise.all([
    send("Page.enable"),
    send("Runtime.enable"),
    send("Runtime.addBinding", { name: binding, executionContextName: world }),
    send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${observeStartup})(${JSON.stringify({ ...input, binding })})`,
      worldName: world,
      runImmediately: true,
    }),
  ])
  async function unmet() {
    if (context === undefined) return new Unopened("unopened")
    const { result } = await send("Runtime.evaluate", {
      contextId: context,
      expression: `${observerName}.unmet()`,
      returnByValue: true,
    })
    const conditions: ReturnType<Observer["unmet"]> = result.value ?? []
    return new Unopened("timeout", conditions)
  }
  return async () => {
    const limit = Promise.withResolvers<never>()
    const timer = setTimeout(
      () => unmet().then(limit.reject, () => limit.reject(new Unopened("timeout"))),
      readyLimit,
    )
    try {
      return await Promise.race([done.promise, limit.promise])
    } finally {
      clearTimeout(timer)
    }
  }
}

const conditions = ({ milestones = {}, ready }: Scenario) => ({ milestones, ready })

/** Watch the next toolbar popup from the moment Chrome creates it. */
async function watchPopup(context: BrowserContext, scenario: Scenario, address: string) {
  const browser = context.browser()
  if (!browser) throw new Error("Chrome closed")
  const cdp = await browser.newBrowserCDPSession()
  const before = new Set((await cdp.send("Target.getTargets")).targetInfos.map((t) => t.targetId))
  const found = Promise.withResolvers<() => Promise<Times>>()
  found.promise.catch(() => {})
  cdp.on("Target.targetCreated", ({ targetInfo: { type, targetId } }) => {
    if (type !== "other" || before.has(targetId)) return
    before.add(targetId)
    cdp
      .send("Target.attachToTarget", { targetId })
      .then(({ sessionId }) =>
        startObserver(
          {
            send: toolbarCommands(cdp, sessionId),
            on: (_, listener) =>
              cdp.on("Target.receivedMessageFromTarget", (event) => {
                if (event.sessionId !== sessionId) return
                const { method, params } = JSON.parse(event.message)
                if (method === "Runtime.bindingCalled") listener(params)
              }),
          },
          { ...conditions(scenario), address },
        ),
      )
      .then(found.resolve, found.reject)
  })
  await cdp.send("Target.setDiscoverTargets", { discover: true })
  return {
    times: async () => (await found.promise)(),
    [Symbol.asyncDispose]: () => cdp.detach(),
  }
}

async function openFixture(
  page: Page,
  fixture: NonNullable<Extract<Scenario, { page?: unknown }>["page"]>,
) {
  // Chrome requests an address without a path as the root path.
  const { href: url } = new URL(fixture.url ?? "https://page.fixture.test/")
  // Page routes run before the profile's own, which refuses every request.
  await page.route("**/*", (route) =>
    route.request().url() === url && route.request().isNavigationRequest()
      ? route.fulfill(fixtureDocument(fixture, policy))
      : route.abort(),
  )
  await page.goto(url, { waitUntil: "commit" })
  return url
}

async function observePage(page: Page, scenario: Scenario, address: string) {
  const session = await page.context().newCDPSession(page)
  return startObserver(
    { send: session.send.bind(session), on: (event, listener) => void session.on(event, listener) },
    { ...conditions(scenario), address },
  )
}

async function open(
  context: BrowserContext,
  id: string,
  scenario: Scenario,
  popup: string | undefined,
): Promise<Times> {
  // Closing at once would push the page's remaining work into the next open.
  const finished = async (times: Promise<Times>) => {
    const result = await times
    await Bun.sleep(quiet.opened)
    return result
  }
  await using page = await context.newPage()
  const origin = `chrome-extension://${id}/`
  if (scenario.kind === "newTab") {
    const times = await observePage(page, scenario, origin)
    await page.goto("chrome://newtab", { waitUntil: "commit" })
    return await finished(times())
  }
  if (scenario.kind === "content") {
    const times = await observePage(page, scenario, scenario.page.url)
    await openFixture(page, scenario.page)
    return await finished(times())
  }
  await openFixture(page, scenario.page ?? blank)
  await page.waitForLoadState("load")
  await page.bringToFront()
  await using watched = await watchPopup(context, scenario, origin)
  await using _popup = await openToolbar(page, id, popup).catch(() => {
    throw new Unopened("unopened")
  })
  return await finished(watched.times())
}

/** Leave no extension page behind: an open one keeps the extension's process warm. */
async function seed(context: BrowserContext, id: string, { storage }: Scenario) {
  await using page = await context.newPage()
  await resetStorage(page, id)
  if (!storage) return
  const stored = await page.evaluate(async ({ local, sync }) => {
    if (!chrome.storage) return false
    try {
      if (local) await chrome.storage.local.set(local)
      if (sync) await chrome.storage.sync.set(sync)
      return true
    } catch {
      return false
    }
  }, storage)
  if (!stored) throw new Unopened("storage")
}

async function launch(extension: string, directory: string) {
  const context = await launchBrowser(true, undefined, { directory, extension }).catch(() => {
    throw new Diagnostic({
      code: "LAPEL_DRIVER_UNAVAILABLE",
      phase: "benchmark",
      message: "Could not start isolated Chromium.",
      next: "Install Chromium with bunx playwright install chromium and check the browser sandbox.",
    })
  })
  // One stalled renderer must not hold the whole run.
  const guard = guardChromeProfile(() => context.close(), readyLimit * 2)
  try {
    await context.route(/^https?:/, (route) => route.abort())
    const id = await guard(() => loaded(context, extension))
    return {
      id,
      context,
      guard,
      version: context.browser()?.version() ?? "",
      [Symbol.asyncDispose]: () => context.close(),
    }
  } catch (error) {
    await context.close()
    throw error
  }
}

/** Attaching can lose the race with a popup's first script. Such an open says nothing. */
async function retried<A>(run: () => Promise<A>) {
  for (let attempt = 1; ; attempt++)
    try {
      return await run()
    } catch (error) {
      if (!(error instanceof Unopened) || error.reason !== "late" || attempt === 3) throw error
    }
}

/** Measure one scenario on one unpacked build. Every profile lives under `directory`. */
export async function benchmarkBuild(unpacked: string, scenario: Scenario, directory: string) {
  const extension = await realpath(unpacked)
  const popup = scenarioPage(extension, "popup")
  await using cleanup = new AsyncDisposableStack()
  const profiles = await mkdtemp(join(directory, "profiles-"))
  cleanup.defer(() => rm(profiles, { recursive: true, force: true }))
  const seeded = join(profiles, "seeded")
  let version: string
  {
    await using chrome = await launch(extension, seeded)
    version = chrome.version
    await chrome.guard(() => seed(chrome.context, chrome.id, scenario))
  }
  let opened: Awaited<ReturnType<typeof launch>> | undefined
  cleanup.defer(async () => opened?.[Symbol.asyncDispose]())

  async function copyProfile() {
    const profile = await mkdtemp(join(profiles, "open-"))
    await cp(seeded, profile, { recursive: true })
    return profile
  }
  async function warm() {
    opened ??= await launch(extension, await copyProfile())
    const { context, guard, id } = opened
    return retried(() =>
      guard(async () => {
        await seed(context, id, scenario)
        await Bun.sleep(quiet.seeded)
        return open(context, id, scenario, popup)
      }),
    )
  }
  const owned = cleanup.move()
  return {
    version,
    /** The first open in a Chrome that has just started. */
    cold: () =>
      retried(async () => {
        const profile = await copyProfile()
        try {
          await using chrome = await launch(extension, profile)
          await Bun.sleep(quiet.launched)
          return await chrome.guard(() => open(chrome.context, chrome.id, scenario, popup))
        } finally {
          await rm(profile, { recursive: true, force: true })
        }
      }),
    /** Another open in a Chrome that stays running. */
    warm,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  }
}
