import type { BrowserContext, Route } from "playwright"
import { type fixtureResponse, fixtureUrl } from "../testing/fixture-protocol.ts"
import type { BrowserStep, Installation } from "../testing/protocol.ts"
import * as Observation from "./observations.ts"

type ServiceStep = Extract<BrowserStep, { op: "fixture.service" }>
type PendingStep = Extract<BrowserStep, { op: "fixture.expectPending" }>
type ConnectionStep = Extract<BrowserStep, { op: "fixture.disconnect" | "fixture.reconnect" }>

export function respond(route: Route, response: typeof fixtureResponse.Type) {
  if (response.unavailable) return route.abort("connectionrefused")
  return route.fulfill({
    status: response.status ?? 200,
    contentType: "application/json",
    body: JSON.stringify(response.json),
  })
}

interface Service {
  readonly response: ServiceStep["route"]
  readonly pending: Set<Route>
  wake?: () => void
}

async function retire(service: Service) {
  const pending = [...service.pending]
  service.pending.clear()
  service.wake?.()
  await Promise.all(pending.map((route) => route.abort()))
}

async function expectPending(service: Service, context: BrowserContext) {
  // Exclude fetches already cancelled by the worker, even if Playwright
  // still needs us to release the interception handle when we retire it.
  const pending = () =>
    [...service.pending].some((route) => {
      const request = route.request()
      const worker = request.serviceWorker()
      return !request.failure() && worker && context.serviceWorkers().includes(worker)
    })
  if (!pending()) {
    const ready = Promise.withResolvers<void>()
    service.wake = ready.resolve
    const deadline = setTimeout(ready.resolve, 4000)
    try {
      await ready.promise
    } finally {
      clearTimeout(deadline)
      delete service.wake
    }
  }
  if (!pending()) throw new Error("Expected a pending worker request")
  return Observation.playwright
}

// The toolbar is a CDP-only target. Serving its Playwright preview would let
// a preview pass with a response unavailable to the real popup. Only the
// installed worker can consume these routes. Page responses stay local.
export async function fixtureNetwork(
  context: BrowserContext,
  installation: Installation,
  extensionId: () => string | undefined,
) {
  const routes = new Map<string, Service>()
  let online: boolean | undefined
  await context.route(/^https?:/, (route) => {
    const request = route.request()
    const id = extensionId()
    const worker = request.serviceWorker()
    const service = routes.get(`${request.method()} ${request.url()}`)
    if (
      !id ||
      !worker?.url().startsWith(`chrome-extension://${id}/`) ||
      !service ||
      request.isNavigationRequest() ||
      request.redirectedFrom() ||
      !["fetch", "xhr"].includes(request.resourceType())
    )
      return route.abort()
    if (online === false) return route.abort("internetdisconnected")
    if (!service.response.stall) return respond(route, service.response)
    // Playwright waits for abort or fulfill even after this callback returns.
    service.pending.add(route)
    service.wake?.()
  })

  async function retireAll() {
    await Promise.all([...routes.values()].map(retire))
  }
  return {
    /** Undefined until the case changes the container's own connection state. */
    get online() {
      return online
    },
    async step(step: ServiceStep | PendingStep | ConnectionStep) {
      if (step.op === "fixture.disconnect" || step.op === "fixture.reconnect") {
        const next = step.op === "fixture.reconnect"
        if (online === next) throw new Error("Unexpected connection change")
        online = next
        if (!online) await retireAll()
        return Observation.fixture
      }
      const { op, route } = step
      const url = fixtureUrl(route.url)
      if (!url || !installation.origins.includes(url.origin))
        throw new Error("Undeclared fixture service")
      const key = `${route.method} ${url.href}`
      const prior = routes.get(key)
      if (op === "fixture.expectPending") {
        if (online === false || !prior?.response.stall)
          throw new Error("Expected a stalled worker service")
        return expectPending(prior, context)
      }
      routes.set(key, { response: route, pending: new Set() })
      if (prior) await retire(prior)
      return Observation.fixture
    },
    retire: retireAll,
    async close() {
      const cleanup = retireAll()
      routes.clear()
      await cleanup
    },
  }
}
