import type { FaultArm } from "../testing/fault-protocol.ts"

export interface ClockState {
  /** Virtual time minus real time while running. */
  readonly skew: number
  /** The current virtual time while paused. */
  readonly paused?: number
}

export interface RealmSetup {
  readonly binding: string
  readonly faults: readonly FaultArm[]
  readonly clock?: ClockState
}

// Serialized into the installed worker before its first script runs. The package
// stays unchanged on disk and in Chrome. Without an armed fault every wrapper
// forwards the original call, and the controller is reachable only from CDP.
export function workerRealm({ binding, faults, clock }: RealmSetup) {
  const notify: unknown = Reflect.get(globalThis, binding)
  if (typeof notify !== "function") throw new Error("Fixture channel unavailable")
  Reflect.deleteProperty(globalThis, binding)
  const armed = new Map(faults.map((fault) => [fault.token, fault]))
  const claimed = new Set<number>()
  const held = new Map<number, () => void>()
  // Chrome closes a reply channel once its callback is collected. Keep dropped
  // callbacks so a caller sees silence instead of a collection-dependent error.
  const dropped: (() => void)[] = []

  function report({ op, token }: FaultArm) {
    if (op !== "fault.storageUnavailable") armed.delete(token)
    else if (claimed.has(token)) return
    claimed.add(token)
    Reflect.apply(notify as (message: string) => void, undefined, [String(token)])
  }

  function refused(method: string, args: readonly unknown[]) {
    // A callback reads chrome.runtime.lastError, which only Chrome can set.
    if (args.some((arg) => typeof arg === "function")) return false
    const [items] = args
    for (const fault of armed.values()) {
      if (
        fault.op === "fault.storageUnavailable" ||
        (fault.op === "fault.refuseWrite" &&
          method === "set" &&
          items !== null &&
          typeof items === "object" &&
          Object.hasOwn(items, fault.key))
      ) {
        report(fault)
        return true
      }
    }
    return false
  }

  function replace(owner: object, name: string, value: unknown) {
    Object.defineProperty(owner, name, { value, configurable: true, writable: true })
  }

  const local: object | undefined = chrome.storage?.local
  if (local) {
    for (const name of ["get", "getKeys", "getBytesInUse", "set", "remove", "clear"]) {
      const original: unknown = Reflect.get(local, name)
      if (typeof original !== "function") continue
      replace(local, name, (...args: unknown[]) =>
        refused(name, args)
          ? Promise.reject(new Error("Storage refused by the test fixture"))
          : Reflect.apply(original, local, args),
      )
    }
  }

  type Listener = (message: unknown, sender: unknown, respond: (reply: unknown) => void) => unknown
  const event = chrome.runtime.onMessage
  const add = event.addListener.bind(event)
  const remove = event.removeListener.bind(event)
  const has = event.hasListener.bind(event)
  const listeners = new Map<Listener, Listener>()

  function claim(message: unknown) {
    if (
      message === null ||
      typeof message !== "object" ||
      Reflect.get(message, "_tag") !== "lapel/Worker"
    )
      return
    const action = Reflect.get(message, "action")
    for (const fault of armed.values()) {
      if (
        (fault.op === "fault.dropReply" || fault.op === "fault.holdReply") &&
        fault.action === action &&
        !claimed.has(fault.token)
      )
        return fault
    }
  }

  // The action always runs. Only delivery of its reply changes.
  function intercept(listener: Listener): Listener {
    return (message, sender, respond) => {
      const fault = claim(message)
      if (!fault) return listener(message, sender, respond)
      claimed.add(fault.token)
      let replied = false
      let accepted = false
      try {
        const result = listener(message, sender, (reply) => {
          if (replied) return
          replied = true
          const deliver = () => respond(reply)
          if (!armed.has(fault.token)) return deliver()
          if (fault.op === "fault.holdReply") held.set(fault.token, deliver)
          else dropped.push(deliver)
          report(fault)
        })
        accepted = result === true || replied
        return accepted || result
      } finally {
        // A rejected message did not reach the action. Wait for the next one.
        if (!accepted) claimed.delete(fault.token)
      }
    }
  }
  replace(event, "addListener", (listener: Listener) => {
    const wrapped = listeners.get(listener) ?? intercept(listener)
    listeners.set(listener, wrapped)
    add(wrapped)
  })
  replace(event, "removeListener", (listener: Listener) => {
    remove(listeners.get(listener) ?? listener)
    listeners.delete(listener)
  })
  replace(event, "hasListener", (listener: Listener) => has(listeners.get(listener) ?? listener))

  function virtualClock(initial: ClockState) {
    interface Timer {
      due: number
      readonly every?: number
      readonly run: () => void
      native?: ReturnType<typeof setTimeout>
    }
    const timers = new Map<number, Timer>()
    const later = globalThis.setTimeout.bind(globalThis)
    const cancel = globalThis.clearTimeout.bind(globalThis)
    const elapsed = performance.now.bind(performance)
    const start = Date.now() - elapsed()
    let { skew, paused } = initial
    let sequence = 0
    const now = () => paused ?? start + elapsed() + skew
    const origin = now() - elapsed()

    replace(performance, "now", () => now() - origin)
    replace(
      globalThis,
      "Date",
      new Proxy(Date, {
        apply: (Native) => new Native(now()).toString(),
        construct: (Native, args, target) =>
          Reflect.construct(Native, args.length ? args : [now()], target),
        get: (Native, key) =>
          key === "now" ? () => Math.trunc(now()) : Reflect.get(Native, key, Native),
      }),
    )

    function fire(id: number) {
      const timer = timers.get(id)
      if (!timer) return
      if (timer.every === undefined) timers.delete(id)
      else {
        timer.due = now() + timer.every
        schedule(id, timer)
      }
      timer.run()
    }
    function schedule(id: number, timer: Timer) {
      if (paused === undefined) timer.native = later(() => fire(id), Math.max(0, timer.due - now()))
    }
    const timer =
      (repeat: boolean) =>
      (callback: unknown, delay?: unknown, ...args: unknown[]) => {
        if (typeof callback !== "function") throw new TypeError("Expected a timer callback")
        const id = ++sequence
        const run = () => {
          Reflect.apply(callback, globalThis, args)
        }
        // Timers use a signed 32-bit delay. Zero means "yield", so it must keep
        // running for a paused worker to process events and storage replies.
        const wait = Math.max(0, Number(delay) | 0)
        if (!repeat && wait === 0) {
          const entry: Timer = { due: Infinity, run }
          timers.set(id, entry)
          entry.native = later(() => fire(id), 0)
          return id
        }
        const every = Math.max(1, wait)
        const entry: Timer = { due: now() + every, run, ...(repeat && { every }) }
        timers.set(id, entry)
        schedule(id, entry)
        return id
      }
    const clear = (id: unknown) => {
      if (typeof id !== "number") return
      cancel(timers.get(id)?.native)
      timers.delete(id)
    }
    replace(globalThis, "setTimeout", timer(false))
    replace(globalThis, "setInterval", timer(true))
    replace(globalThis, "clearTimeout", clear)
    replace(globalThis, "clearInterval", clear)

    const state = (): ClockState => ({ skew, ...(paused !== undefined && { paused }) })
    const turn = (task?: () => void) =>
      new Promise<void>((resolve) =>
        later(() => {
          try {
            task?.()
          } finally {
            resolve()
          }
        }, 0),
      )
    return {
      state,
      pause() {
        paused = now()
        for (const timer of timers.values()) if (timer.due !== Infinity) cancel(timer.native)
        return state()
      },
      resume() {
        if (paused === undefined) throw new Error("Clock is running")
        skew = paused - (start + elapsed())
        paused = undefined
        for (const [id, timer] of timers) if (timer.due !== Infinity) schedule(id, timer)
        return state()
      },
      async advance(millis: number) {
        if (paused === undefined) throw new Error("Clock is running")
        const target = paused + millis
        const deadline = elapsed() + 4000
        for (;;) {
          let next: [number, Timer] | undefined
          for (const entry of timers)
            if (entry[1].due <= target && (!next || entry[1].due < next[1].due)) next = entry
          if (!next) break
          if (elapsed() > deadline) throw new Error("Too many timers")
          const [id, { due }] = next
          paused = Math.max(paused, due)
          // Run each callback in its own task, then let promise chains and
          // zero-delay yields schedule more work inside this interval.
          await turn(() => fire(id))
          for (let i = 0; i < 3; i++) await turn()
        }
        paused = target
        return state()
      },
    }
  }
  const time = clock && virtualClock(clock)

  return {
    arm(fault: FaultArm) {
      const storage = fault.op === "fault.refuseWrite" || fault.op === "fault.storageUnavailable"
      if (storage && !local) return false
      armed.set(fault.token, fault)
      return true
    },
    /** True only when this call delivered a held reply. */
    recover(token: number) {
      armed.delete(token)
      const deliver = held.get(token)
      held.delete(token)
      deliver?.()
      return !!deliver
    },
    pause: () => time?.pause(),
    resume: () => time?.resume(),
    advance: (millis: number) => time?.advance(millis),
  }
}

export type WorkerRealm = ReturnType<typeof workerRealm>
