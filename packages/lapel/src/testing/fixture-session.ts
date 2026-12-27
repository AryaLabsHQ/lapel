import type { Effect } from "effect"
import type { ScenarioError } from "./browser.ts"
import type { fixtureSteps } from "./fixture-protocol.ts"

type Step = (typeof fixtureSteps)[number]["Type"]
type Send = (step: Step, current?: symbol) => Effect.Effect<void, ScenarioError>
type Input<Op extends Step["op"]> = Extract<Step, { op: Op }>

export function fixtureApi(send: Send) {
  return {
    /** Wait for an installed worker fetch held by a matching stall route. */
    expectPending: (route: Input<"fixture.expectPending">["route"]) =>
      send({ op: "fixture.expectPending", route }),
    /** Replace an exact extension service route until the scenario ends. */
    service: (route: Input<"fixture.service">["route"]) => send({ op: "fixture.service", route }),
  }
}

export function documentFixtures(send: Send, current: symbol) {
  return {
    /** Set and confirm a web permission on this HTTPS fixture's origin. */
    permission: (permission: Input<"page.permission">["permission"]) =>
      send({ op: "page.permission", permission }, current),
    expectActive: () => send({ op: "page.expectActive" }, current),
    viewport: (viewport: Input<"page.viewport">["viewport"]) =>
      send({ op: "page.viewport", viewport }, current),
    media: (media: Input<"page.media">["media"]) => send({ op: "page.media", media }, current),
    /** Set Date in the fixture document. Timers and extension workers keep real time. */
    time: (time: number) => send({ op: "page.time", time }, current),
    /** Trigger a declared fetch without transferring response data out of the page. */
    fetch: (url: string) => send({ op: "page.fetch", url }, current),
  }
}
