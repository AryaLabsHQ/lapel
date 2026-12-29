import { Duration, Effect, type Scope } from "effect"
import { recordCodec, type StorageArea, storageCodec } from "../chrome/storage.ts"
import { ScenarioError } from "./browser.ts"
import type { FaultArm, faultSteps, PageFault } from "./fault-protocol.ts"
import type { fixtureSteps } from "./fixture-protocol.ts"
import type { BrowserStep } from "./protocol.ts"

type PageFaultStep = Extract<BrowserStep, { op: "newTab.fault" | "popup.fault" }>
type Step =
  (typeof fixtureSteps)[number]["Type"] | (typeof faultSteps)[number]["Type"] | PageFaultStep
type Send = (step: Step, current?: symbol) => Effect.Effect<void, ScenarioError>
type Input<Op extends Step["op"]> = Extract<Step, { op: Op }>

/** A fault injected into an extension worker or page. It ends with its scope unless recovered first. */
export interface Fault {
  /**
   * Wait up to four seconds until the extension hits the fault. Confirm every fault
   * exactly once. An unconfirmed fault fails the case.
   */
  readonly expectInjected: () => Effect.Effect<void, ScenarioError>
  /** End an outage, deliver a held reply or disarm a fault that has not fired. */
  readonly recover: () => Effect.Effect<void, ScenarioError>
}

interface Session {
  /** False once the case completed or a driver step failed. The driver then discards the profile. */
  readonly active: () => boolean
  readonly send: Send
}
type Held<A = void> = Effect.Effect<A, ScenarioError, Scope.Scope>
type Method = { readonly id: string; readonly rpc: { readonly _tag: string } }
type Store = {
  readonly area?: StorageArea
  readonly [storageCodec]: { readonly key: string }
}

// Call send before returning the Effect. Its captured stack points at the author's line.
function scoped(
  { active, send }: Session,
  acquire: Step,
  release: Step,
  released: () => boolean,
): Held {
  return Effect.acquireRelease(send(acquire), () =>
    Effect.suspend(() => (active() && !released() ? Effect.orDie(send(release)) : Effect.void)),
  )
}

export type RefuseWrites =
  | { readonly area?: "local"; readonly limit?: "Space" }
  | { readonly area: "sync"; readonly limit?: NonNullable<PageFault["limit"]> }

export function faultApi(session: Session) {
  const unconfirmed = new Map<number, Step["op"]>()
  let sequence = 0

  function inject(
    steps: (token: number) => { readonly arm: Step; readonly expect: Step; readonly recover: Step },
    ended = () => false,
  ): Held<Fault> {
    const token = ++sequence
    let recovered = false
    const { arm, expect, recover } = steps(token)
    return scoped(session, arm, recover, () => recovered || ended()).pipe(
      Effect.map(() => {
        unconfirmed.set(token, expect.op)
        return {
          expectInjected: () =>
            session.send(expect).pipe(Effect.tap(Effect.sync(() => unconfirmed.delete(token)))),
          recover: () => {
            const step = session.send(recover)
            return Effect.suspend(() => {
              if (recovered)
                return Effect.fail(
                  new ScenarioError({ operation: recover.op, reason: "InvalidStep" }),
                )
              recovered = true
              return step
            })
          },
        }
      }),
    )
  }

  const inWorker = (create: (token: number) => FaultArm) =>
    inject((token) => ({
      arm: create(token),
      expect: { op: "fault.expectInjected", token },
      recover: { op: "fault.recover", token },
    }))

  return {
    /** The first fault that never fired. It leaves the recovery path unobserved. */
    unconfirmed: () => unconfirmed.values().next().value,
    /** Refuse one page's writes. Its fault ends with the page. */
    refuseWrites: (
      page:
        { readonly op: "newTab.fault"; readonly token: number } | { readonly op: "popup.fault" },
      { area, limit }: RefuseWrites,
      ended: () => boolean,
    ) =>
      inject(
        (fault) => ({
          arm: {
            ...page,
            fault,
            action: "refuse",
            ...(area === "sync" && { area }),
            ...(limit && { limit }),
          },
          expect: { ...page, fault, action: "expect" },
          recover: { ...page, fault, action: "recover" },
        }),
        ended,
      ),
    api: {
      /** Refuse the worker's next chrome.storage.local.set that includes this key. */
      refuseNextWrite: (target: string | Store) =>
        inWorker((token) => ({
          op: "fault.refuseWrite",
          token,
          key: typeof target === "string" ? target : target[storageCodec].key,
        })),
      /** Reject the worker's local storage reads and writes until recovery. */
      storageUnavailable: () => inWorker((token) => ({ op: "fault.storageUnavailable", token })),
      /** Run the next request for this action, then discard its reply. */
      dropNextReply: (method: Method) =>
        inWorker((token) => ({ op: "fault.dropReply", token, action: method.rpc._tag })),
      /** Run the next request for this action, then hold its reply until recovery. */
      holdNextReply: (method: Method) =>
        inWorker((token) => ({ op: "fault.holdReply", token, action: method.rpc._tag })),
    },
  }
}

type StoredRecord<K extends string = string> = {
  readonly area?: StorageArea
  readonly [recordCodec]: {
    readonly decode: (
      items: unknown,
    ) => Effect.Effect<{ readonly [P in K]: { readonly _tag: string } }, unknown>
  }
}

// Every schema that accepts all of these accepts any JSON, so nothing can corrupt it.
const malformed = [null, [], false, -0.5, "\u0000", { "lapel/corrupt": [null] }] as const

export function corruptApi(send: Send) {
  /** Replace an existing value with JSON its own schema rejects. The app must recover by itself. */
  function corrupt(store: Store): Effect.Effect<void, ScenarioError>
  function corrupt<K extends string>(
    store: StoredRecord<K>,
    field: NoInfer<K>,
  ): Effect.Effect<void, ScenarioError>
  function corrupt(store: Store | StoredRecord, field?: string) {
    const area = store.area === "sync" ? { area: store.area } : {}
    // A versioned store reads only { version, value }, so null never decodes.
    if (storageCodec in store)
      return send({ ...area, op: "storage.corrupt", key: store[storageCodec].key, value: null })
    const steps = malformed.map((value) =>
      send({ ...area, op: "storage.corrupt", key: field ?? "", value }),
    )
    return Effect.gen(function* () {
      for (const [index, value] of malformed.entries()) {
        const decoded = yield* Effect.exit(
          Effect.suspend(() => store[recordCodec].decode({ [field ?? ""]: value })),
        )
        const step = steps[index]
        if (
          decoded._tag === "Success" &&
          field &&
          decoded.value[field]?._tag === "Malformed" &&
          step
        )
          return yield* step
      }
      return yield* new ScenarioError({ operation: "storage.corrupt", reason: "InvalidStep" })
    })
  }
  return corrupt
}

export function clockApi(session: Session, paused: () => boolean) {
  return {
    /** Stop timers and time in the installed worker. Resumes when the scope closes. */
    pause: () => scoped(session, { op: "clock.pause" }, { op: "clock.resume" }, () => !paused()),
    /** Run every worker timer due within this duration, in order. */
    advance: (duration: Duration.Input) => {
      const millis = Duration.fromInput(duration).pipe((input) =>
        input._tag === "Some" ? Duration.toMillis(input.value) : Number.NaN,
      )
      return session.send({ op: "clock.advance", millis })
    },
    resume: () => session.send({ op: "clock.resume" }),
  }
}

export function fixtureApi(session: Session, offline: () => boolean) {
  const { send } = session
  return {
    /** Refuse every fixture response and report the browser offline. Reconnects with the scope. */
    disconnect: () =>
      scoped(session, { op: "fixture.disconnect" }, { op: "fixture.reconnect" }, () => !offline()),
    /** Restore responses and report the browser online. Call first to start a case online. */
    reconnect: () => send({ op: "fixture.reconnect" }),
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
