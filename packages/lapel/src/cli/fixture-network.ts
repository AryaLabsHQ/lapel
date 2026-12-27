import type { BrowserContext, Route } from "playwright"
import type { fixtureResponse } from "../testing/fixture-protocol.ts"
import type { BrowserStep, Installation } from "../testing/protocol.ts"
import * as Observation from "./observations.ts"

type ServiceStep = Extract<BrowserStep, { op: "fixture.service" }>
type PendingStep = Extract<BrowserStep, { op: "fixture.expectPending" }>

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

// Install above the profile's deny-all handler. Match only this extension's
// own worker or documents. Page fixtures have a separate, same-origin table.
export async function fixtureNetwork(
  context: BrowserContext,
  installation: Installation,
  extensionId: () => string | undefined,
) {
  const routes = new Map<string, Service>()
  await context.route(/^https?:/, (route) => {
    const request = route.request()
    const id = extensionId()
    const service = routes.get(`${request.method()} ${request.url()}`)
    if (
      !id ||
      !service ||
      request.isNavigationRequest() ||
      request.redirectedFrom() ||
      !["fetch", "xhr"].includes(request.resourceType())
    )
      return route.abort()
    const worker = request.serviceWorker()
    const origin = worker?.url() ?? request.frame().url()
    if (!origin.startsWith(`chrome-extension://${id}/`)) return route.abort()
    if (!service.response.stall) return respond(route, service.response)
    if (!worker) return route.abort()
    // Playwright waits for abort or fulfill even after this callback returns.
    service.pending.add(route)
    service.wake?.()
  })

  async function retireAll() {
    await Promise.all([...routes.values()].map(retire))
  }
  return {
    async step({ op, route }: ServiceStep | PendingStep) {
      const url = new URL(route.url)
      if (!installation.origins.includes(url.origin)) throw new Error("Undeclared fixture service")
      const key = `${route.method} ${url.href}`
      const prior = routes.get(key)
      if (op === "fixture.expectPending") {
        if (!prior?.response.stall) throw new Error("Expected a stalled worker service")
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
