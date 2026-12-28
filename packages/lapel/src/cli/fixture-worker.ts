import type { CDPSession } from "playwright"
import { type FaultArm, isFaultArm } from "../testing/fault-protocol.ts"
import type { BrowserStep } from "../testing/protocol.ts"
import type { StepObservation } from "./browser-driver.ts"
import { type ClockState, type RealmSetup, type WorkerRealm, workerRealm } from "./fixture-realm.ts"
import * as Observation from "./observations.ts"

type WorkerStep = Extract<BrowserStep, { op: `fault.${string}` | `clock.${string}` }>

export interface WorkerFixture {
  /** Prepare the next start of this worker target. */
  attach(targetId: string): Promise<void>
  /** Confirm that the running worker started with the fixture installed. */
  ready(): Promise<void>
  step(step: WorkerStep): Promise<StepObservation>
}

const binding = "__lapelFixture"
const unavailable = () => new Error("Worker fixture unavailable")

// Every start runs through an instrumentation breakpoint, including a cold wake.
// The host owns fault state, so a fault that has not fired survives a restart.
export function workerFixture(cdp: CDPSession, uses: { readonly clock: boolean }): WorkerFixture {
  const armed = new Map<number, FaultArm>()
  const holds = new Set<number>()
  const injected = new Set<number>()
  const confirmed = new Set<number>()
  let clock: ClockState = { skew: 0 }
  let session: string | undefined
  let realm: string | undefined
  let failed = false
  let sequence = 0
  const replies = new Map<number, PromiseWithResolvers<unknown>>()
  let wake: (() => void) | undefined

  async function send(method: string, params: object = {}) {
    const sessionId = session
    if (!sessionId) throw unavailable()
    const id = ++sequence
    const reply = Promise.withResolvers<unknown>()
    replies.set(id, reply)
    const timer = setTimeout(() => reply.reject(unavailable()), 6000)
    try {
      await cdp.send("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({ id, method, params }),
      })
      return await reply.promise
    } finally {
      clearTimeout(timer)
      replies.delete(id)
    }
  }

  // Resume after every pause. An extension's own debugger statement must not
  // stop the worker just because the fixture enabled the debugger.
  async function paused(reason: string) {
    try {
      if (reason === "instrumentation" && !realm) {
        const setup: RealmSetup = {
          binding,
          faults: [...armed.values()],
          ...(uses.clock && { clock }),
        }
        const reply = await send("Runtime.evaluate", {
          expression: `(${workerRealm})(${JSON.stringify(setup)})`,
        })
        const { result, exceptionDetails } = reply as {
          result?: { objectId?: string }
          exceptionDetails?: unknown
        }
        if (exceptionDetails || !result?.objectId) throw unavailable()
        realm = result.objectId
      }
    } catch {
      failed = true
    } finally {
      await send("Debugger.resume").catch(() => {
        failed = true
      })
    }
  }

  cdp.on("Target.receivedMessageFromTarget", (event) => {
    if (event.sessionId !== session) return
    const message = JSON.parse(event.message)
    if (message.id !== undefined) {
      const reply = replies.get(message.id)
      // Protocol errors can echo evaluated keys and values.
      if (message.error) reply?.reject(unavailable())
      else reply?.resolve(message.result)
      return
    }
    switch (message.method) {
      case "Runtime.executionContextsCleared":
      case "Runtime.executionContextDestroyed":
        realm = undefined
        break
      case "Debugger.paused":
        void paused(message.params.reason)
        break
      case "Runtime.bindingCalled": {
        if (message.params.name !== binding) return
        const token = Number(message.params.payload)
        const fault = armed.get(token)
        if (!fault) return
        injected.add(token)
        if (fault.op !== "fault.storageUnavailable") armed.delete(token)
        wake?.()
      }
    }
  })
  cdp.on("Target.detachedFromTarget", (event) => {
    if (event.sessionId !== session) return
    session = undefined
    realm = undefined
    for (const reply of replies.values()) reply.reject(unavailable())
  })

  async function call<K extends keyof WorkerRealm>(
    method: K,
    ...args: Parameters<WorkerRealm[K]>
  ): Promise<Awaited<ReturnType<WorkerRealm[K]>>> {
    if (!realm || failed) throw unavailable()
    const reply = await send("Runtime.callFunctionOn", {
      objectId: realm,
      functionDeclaration: "function (method, args) { return this[method](...args) }",
      arguments: [{ value: method }, { value: args }],
      awaitPromise: true,
      returnByValue: true,
      silent: true,
    })
    const { result, exceptionDetails } = reply as {
      result: { value: Awaited<ReturnType<WorkerRealm[K]>> }
      exceptionDetails?: unknown
    }
    if (exceptionDetails) throw unavailable()
    return result.value
  }

  async function expectInjected(token: number) {
    if (confirmed.has(token)) throw new Error("Fault already confirmed")
    if (!injected.has(token)) {
      const ready = Promise.withResolvers<void>()
      wake = () => {
        if (injected.has(token)) ready.resolve()
      }
      const timer = setTimeout(ready.resolve, 4000)
      try {
        await ready.promise
      } finally {
        clearTimeout(timer)
        wake = undefined
      }
    }
    if (!injected.has(token)) throw new Error("Expected an injected fault")
    confirmed.add(token)
  }

  async function apply(step: WorkerStep) {
    if (failed) throw unavailable()
    if (isFaultArm(step.op)) {
      const fault = step as FaultArm
      armed.set(fault.token, fault)
      if (fault.op === "fault.holdReply") holds.add(fault.token)
      if (!(await call("arm", fault))) throw new Error("Worker storage unavailable")
      return Observation.fixture
    }
    switch (step.op) {
      case "fault.expectInjected":
        await expectInjected(step.token)
        return Observation.cdp
      case "fault.recover": {
        armed.delete(step.token)
        const delivered = await call("recover", step.token)
        // A restart discards the caller's channel together with a held reply.
        if (holds.has(step.token) && injected.has(step.token) && !delivered)
          throw new Error("Held reply was lost")
        return Observation.fixture
      }
      case "clock.pause":
      case "clock.resume": {
        const state = await call(step.op === "clock.pause" ? "pause" : "resume")
        if (!state) throw unavailable()
        clock = state
        return Observation.fixture
      }
      case "clock.advance": {
        const state = await call("advance", step.millis)
        if (!state) throw unavailable()
        clock = state
        return Observation.fixture
      }
    }
    throw new Error("Unknown worker fixture step")
  }

  return {
    async attach(targetId) {
      realm = undefined
      const attached = await cdp.send("Target.attachToTarget", { targetId })
      session = attached.sessionId
      await send("Runtime.enable")
      await send("Runtime.addBinding", { name: binding })
      await send("Debugger.enable")
      await send("Debugger.setInstrumentationBreakpoint", {
        instrumentation: "beforeScriptExecution",
      })
    },
    async ready() {
      const until = performance.now() + 4000
      while (!realm && !failed && performance.now() < until) await Bun.sleep(20)
      if (!realm || failed) throw unavailable()
    },
    step: apply,
  }
}
