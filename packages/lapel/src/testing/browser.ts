import { Cause, Data, Duration, Effect, Schema, type Scope } from "effect"
import type { Command, ContextMenu } from "../browser/index.ts"
import { type Storage as LocalStorage, storageCodec } from "../chrome/storage.ts"
import type { Method, methods } from "../chrome/worker-actions.ts"
import type { ScriptRegistration } from "../registration.ts"
import type { Resource } from "../resource.ts"
import {
  commandId,
  MissingCoverage,
  type PanelCommand,
  pageControls,
  popupControls,
} from "./controls.ts"
import { clockApi, corruptApi, documentFixtures, faultApi, fixtureApi } from "./fixture-session.ts"
import { type BrowserService, BrowserStep, type Installation, isFixturePage } from "./protocol.ts"
import { BrowserScenario, Driver, type Execute } from "./session.ts"

export type { Fault } from "./fixture-session.ts"
export type { Installation } from "./protocol.ts"

export const Page = "page" as const
export const Network = "fixture" as const
export const Keyboard = "keyboard" as const
export const Clipboard = "clipboard" as const
export const Storage = "storage" as const
export const Menu = "menu" as const
export const Popup = "popup" as const
export const Background = "background" as const
export const Extension = "extension" as const
/** Inject storage and reply faults into the installed worker. */
export const Faults = "fault" as const
/** Control timers and time in the installed worker. */
export const Clock = "clock" as const

type Shortcut = ReturnType<typeof Command>
type MenuItem = ReturnType<typeof ContextMenu> & { readonly shortcut?: never }
type Panel = Resource<void> & { readonly commands: unknown }
type Script = Resource<ScriptRegistration> & { readonly matches: readonly string[] }
type Worker = Resource<void> & { readonly [methods]: Readonly<Record<string, unknown>> }
type InstalledTarget = Panel | Worker | Script
type ActionArgs<P, S, E> = NoInfer<
  ([P] extends [typeof Schema.Void.Type] ? { readonly payload?: P } : { readonly payload: P }) &
    (
      | { readonly success: S; readonly error?: never }
      | ([E] extends [never] ? never : { readonly error: E; readonly success?: never })
    )
>
const checkpointId = Symbol("StorageCheckpoint")
export interface StorageCheckpoint {
  readonly [checkpointId]: true
}
type Store<A> = ReturnType<typeof LocalStorage<A>>
type Fields<A> = {
  readonly [K in keyof A]?: A[K] & (string | number | boolean | null)
}
type StringKey<A> = { [K in keyof A]-?: A[K] extends string ? K : never }[keyof A] & string
type Frame = { readonly frame?: string }
type Match = { readonly contains?: boolean }
type Step = BrowserStep["op"]
type Request<Op extends Step> = Omit<Extract<BrowserStep, { op: Op }>, "op">
type FieldRequest = { readonly op: "storage.expectFields"; readonly fields: object } & Omit<
  Request<"storage.expectFields">,
  "fields"
>
export class ScenarioError extends Data.TaggedError("ScenarioError")<{
  readonly operation: Step
  readonly reason: "Closed" | "Busy" | "StaleDocument" | "InvalidStep" | "DriverFailed"
  readonly cause?: unknown
}> {}

const strict = { onExcessProperty: "error" } as const
const decodeStep = Schema.decodeUnknownEffect(BrowserStep, strict)
const decodeScenario = Schema.decodeUnknownOption(BrowserScenario, strict)
const invalid = (operation: Step) => new ScenarioError({ operation, reason: "InvalidStep" })

function services(execute: Execute, { installation, covers }: BrowserScenario) {
  const scripts = new Set<string>()
  let live = true
  let busy = false
  let settled = false
  let paused = false
  let online: boolean | undefined
  let document: symbol | undefined
  let origin: string | undefined
  let popup: Panel | undefined
  let preview = false
  let phase: "pending" | "previous" | "upgraded" | "current" = installation?.previous
    ? "pending"
    : "current"
  const checkpoints = new WeakMap<StorageCheckpoint, number>()
  let nextToken = 0

  function allowed(step: BrowserStep) {
    if (phase === "pending") return step.op === "extension.installPrevious"
    if (step.op === "popup.control" || step.op === "page.control") {
      const { control } = step
      if ("command" in control) {
        if (preview || phase === "previous") return false
        const owner = control.command.split("/")[0]
        if (!owner || (step.op === "popup.control" ? owner !== popup?.id : !scripts.has(owner)))
          return false
      }
    }
    switch (step.op) {
      case "extension.installPrevious":
        return false
      case "extension.upgrade":
        return phase === "previous" && !preview
      case "extension.expectSameId":
        return phase === "upgraded"
      case "page.open":
      case "page.navigate":
        if (!installation) return step.url === undefined
        if (step.op === "page.open" ? document !== undefined : document === undefined) return false
        return !popup && isFixturePage(step, installation)
      case "fixture.expectPending":
        return online !== false && !!installation?.origins.includes(new URL(step.route.url).origin)
      case "fixture.service":
        return !!installation?.origins.includes(new URL(step.route.url).origin)
      case "fixture.disconnect":
      case "fixture.reconnect":
        return !!installation && online !== (step.op === "fixture.reconnect")
      case "clock.pause":
      case "clock.advance":
      case "clock.resume":
        return !!installation && phase !== "previous" && paused === (step.op !== "clock.pause")
      case "fault.refuseWrite":
      case "fault.storageUnavailable":
      case "fault.dropReply":
      case "fault.holdReply":
      case "fault.expectInjected":
      case "fault.recover":
        return !!installation && phase !== "previous"
      case "page.expectActive":
        return !!installation && !!document
      case "page.history":
      case "page.fetch":
        return (
          !!installation &&
          !!document &&
          new URL(step.url).origin === origin &&
          (step.op === "page.fetch" || !popup)
        )
      case "page.permission":
        return !!installation && !!document && !popup && !!origin?.startsWith("https://")
      case "page.viewport":
      case "page.media":
      case "page.time":
      case "page.control":
        return !!installation && !!document && !popup
      case "popup.open":
        return !installation || (!!document && !popup)
      case "popup.control": {
        if (!installation || !popup) return false
        const { control } = step
        if (control.kind === "preview") return !preview
        if (control.kind === "endPreview") return preview
        return true
      }
      case "popup.close":
      case "popup.click":
      case "popup.expectText":
        return !installation || (!!popup && !preview)
      case "popup.expectAction":
        return !!installation && !!popup && !preview && phase !== "previous"
      case "page.expectScript":
      case "page.expectAction":
        return !!installation && !!document && !popup && phase !== "previous"
      case "storage.expectAll":
      case "storage.expectAbsent":
      case "storage.seed":
      case "storage.corrupt":
      case "storage.expectRaw":
      case "storage.checkpoint":
      case "storage.expectUnchanged":
        return !!installation
      default:
        return true
    }
  }

  function send(step: BrowserStep | FieldRequest, current?: symbol) {
    // After suspension the caller's generator frame is gone. The worker reads
    // the lazy stack only if the driver rejects this operation.
    const site = new Error()
    return Effect.suspend(() => {
      const operation = step.op
      if (!live) return Effect.fail(new ScenarioError({ operation, reason: "Closed" }))
      if (busy) return Effect.fail(new ScenarioError({ operation, reason: "Busy" }))
      if (current !== undefined && document !== current)
        return Effect.fail(new ScenarioError({ operation, reason: "StaleDocument" }))
      busy = true
      return Effect.suspend(() => decodeStep(step)).pipe(
        Effect.catchCause(() => Effect.fail(invalid(operation))),
        Effect.flatMap((request) => {
          if (!allowed(request)) return Effect.fail(invalid(operation))
          if (
            (request.op === "popup.control" || request.op === "page.control") &&
            "command" in request.control &&
            !covers?.includes(request.control.command)
          ) {
            return Effect.fail(
              new ScenarioError({
                operation,
                reason: "InvalidStep",
                cause: new MissingCoverage(site),
              }),
            )
          }
          // Even a failed navigation may already have destroyed the old world.
          if (
            operation === "page.navigate" ||
            operation === "page.history" ||
            operation === "extension.upgrade"
          )
            document = undefined
          if (operation === "popup.close" || operation === "extension.upgrade") popup = undefined
          return Effect.suspend(() => execute(request, site)).pipe(
            Effect.onError((cause) =>
              Effect.sync(() => {
                // An interrupted step may still finish in the driver. Let the
                // finalizer fail the case instead of leaving a fault active.
                if (!Cause.hasInterruptsOnly(cause)) settled = true
              }),
            ),
            Effect.mapError(
              (cause) =>
                new ScenarioError({
                  operation,
                  reason: "DriverFailed",
                  ...(!installation && { cause }),
                }),
            ),
            Effect.catchDefect(() =>
              Effect.fail(new ScenarioError({ operation, reason: "DriverFailed" })),
            ),
            Effect.tap(
              Effect.sync(() => {
                if (request.op === "page.expectScript") scripts.add(request.script)
                if (request.op === "popup.control") {
                  if (request.control.kind === "preview") preview = true
                  if (request.control.kind === "endPreview") preview = false
                }
                if (operation === "clock.pause") paused = true
                if (operation === "clock.resume") paused = false
                if (operation === "fixture.disconnect") online = false
                if (operation === "fixture.reconnect") online = true
                if (operation === "extension.installPrevious") phase = "previous"
                if (operation === "extension.upgrade") phase = "upgraded"
                if (operation === "extension.expectSameId") phase = "current"
              }),
            ),
          )
        }),
        Effect.ensuring(
          Effect.sync(() => {
            busy = false
          }),
        ),
      )
    })
  }

  function expectAction<P, S, E>(
    caller: Script | undefined,
    method: Method<P, S, E>,
    args: ActionArgs<P, S, E>,
    current?: symbol,
  ) {
    const operation = caller ? "page.expectAction" : "popup.expectAction"
    return Effect.gen(function* () {
      const sender = caller ?? popup
      if (!sender || !method.from.includes(sender) || method.id !== method.rpc._tag)
        return yield* invalid(operation)
      const expectsFailure = Object.hasOwn(args, "error")
      if (expectsFailure === Object.hasOwn(args, "success")) return yield* invalid(operation)
      const payload = yield* Schema.encodeUnknownEffect(
        Schema.toCodecJson(method.rpc.payloadSchema),
        strict,
      )(args.payload)
      if (expectsFailure) {
        const error = yield* Schema.encodeUnknownEffect(
          Schema.toCodecJson(method.rpc.errorSchema),
          strict,
        )(args.error)
        return { action: method.id, payload, error }
      }
      const success = yield* Schema.encodeUnknownEffect(
        Schema.toCodecJson(method.rpc.successSchema),
        strict,
      )(args.success)
      return { action: method.id, payload, success }
    }).pipe(
      Effect.catchCause(() => Effect.fail(invalid(operation))),
      Effect.flatMap((rpc) =>
        caller
          ? send({ op: "page.expectAction", script: caller.id, ...rpc }, current)
          : send({ op: "popup.expectAction", ...rpc }),
      ),
    )
  }

  function load(op: "page.open" | "page.navigate", input: Request<"page.open">) {
    return send({ ...input, op }).pipe(
      Effect.map(() => {
        scripts.clear()
        origin = input.url && new URL(input.url).origin
        return activate()
      }),
    )
  }

  type Active = ReturnType<typeof documentApi> & {
    readonly history: (input: Request<"page.history">) => Effect.Effect<Active, ScenarioError>
  }

  function activate(): Active {
    const current = Symbol()
    document = current
    return {
      ...documentApi(current),
      history: (input) =>
        send({ ...input, op: "page.history" }, current).pipe(Effect.map(activate)),
    }
  }

  function documentApi(current: symbol) {
    const locate =
      (op: "page.selectText" | "page.click" | "page.expectAttached" | "page.expectAbsent") =>
      (selector: string, options: Frame = {}) =>
        send({ ...options, op, selector }, current)
    const controls = (host?: string) =>
      pageControls((control) =>
        send({ op: "page.control", control, ...(host !== undefined && { host }) }, current),
      )
    return {
      ...controls(),
      overlay: (host: string) => controls(host),
      ...documentFixtures(send, current),
      selectText: locate("page.selectText"),
      click: locate("page.click"),
      expectAttached: locate("page.expectAttached"),
      expectAbsent: locate("page.expectAbsent"),
      expectScript: (script: Script) =>
        send({ op: "page.expectScript", script: script.id }, current),
      expectAction: <P, S, E>(script: Script, method: Method<P, S, E>, args: ActionArgs<P, S, E>) =>
        expectAction(script, method, args, current),
    }
  }

  const session = { send, active: () => live && !settled }
  const faults = faultApi(session)
  const api = {
    fixture: fixtureApi(session, () => online === false),
    fault: faults.api,
    clock: clockApi(session, () => paused),
    extension: {
      installPrevious: () => send({ op: "extension.installPrevious" }),
      upgrade: () => send({ op: "extension.upgrade" }),
      expectSameId: () => send({ op: "extension.expectSameId" }),
    },
    page: {
      open: (input: Request<"page.open">) => load("page.open", input),
      navigate: (input: Request<"page.navigate">) => load("page.navigate", input),
    },
    keyboard: {
      press: (command: Shortcut, options: { readonly keys?: string } = {}) =>
        send({ ...options, op: "keyboard.press", command: command.id }),
    },
    menu: {
      choose: (menu: MenuItem, options: Omit<Request<"menu.choose">, "menu">) =>
        send({ ...options, op: "menu.choose", menu: menu.id }),
    },
    popup: {
      ...popupControls((control) => send({ op: "popup.control", control })),
      open: (panel: Panel) =>
        Effect.gen(function* () {
          yield* send({ op: "popup.open", popup: panel.id })
          popup = panel
        }),
      expectAction: <P, S, E>(method: Method<P, S, E>, args: ActionArgs<P, S, E>) =>
        expectAction(undefined, method, args),
      click: (selector: string) => send({ op: "popup.click", selector }),
      expectText: (selector: string, text: string, options: Match = {}) =>
        send({ ...options, op: "popup.expectText", selector, text }),
      close: () => send({ op: "popup.close" }),
    },
    background: {
      terminate: () => send({ op: "background.terminate" }),
      expectRunning: () => send({ op: "background.expectRunning" }),
    },
    clipboard: {
      expectText: (text: string, options: Match = {}) =>
        send({ ...options, op: "clipboard.expectText", text }),
    },
    storage: {
      expectAll: (values: Schema.JsonObject) => send({ op: "storage.expectAll", values }),
      expectAbsent: (key: string) => send({ op: "storage.expectAbsent", key }),
      seed: (values: Schema.JsonObject) => send({ op: "storage.seed", values }),
      corrupt: corruptApi(send),
      expectRaw: (key: string, path: Request<"storage.expectRaw">["path"], expected: Schema.Json) =>
        send({ op: "storage.expectRaw", key, path, expected }),
      checkpoint: (keys: readonly string[]) =>
        Effect.gen(function* () {
          const token = ++nextToken
          yield* send({ op: "storage.checkpoint", keys, token })
          const handle: StorageCheckpoint = Object.freeze({ [checkpointId]: true as const })
          checkpoints.set(handle, token)
          return handle
        }),
      expectUnchanged: (
        handle: StorageCheckpoint,
        options: { readonly for?: Duration.Input } = {},
      ) =>
        Effect.suspend(() => {
          const token = checkpoints.get(handle)
          const duration = Duration.fromInput(options.for ?? 0)
          if (token === undefined || duration._tag === "None" || Number.isNaN(options.for))
            return Effect.fail(invalid("storage.expectUnchanged"))
          return send({
            op: "storage.expectUnchanged",
            token,
            millis: Duration.toMillis(duration.value),
          })
        }),
      expect: <A>(store: Store<A>, expected: NoInfer<A>) =>
        Effect.gen(function* () {
          const { key, encode } = store[storageCodec]
          const record = installation
            ? yield* Effect.suspend(() => encode(expected)).pipe(
                Effect.catchCause(() => Effect.fail(invalid("storage.expect"))),
              )
            : yield* encode(expected)
          yield* send({ op: "storage.expect", key, record })
        }),
      /** Match selected primitive fields of the stored JSON, allowing dynamic sibling values. */
      expectFields: <A extends object>(
        store: Store<A>,
        fields: Fields<NoInfer<A>>,
        options: { readonly contains?: readonly StringKey<NoInfer<A>>[] } = {},
      ) => {
        const { key, version } = store[storageCodec]
        return send({
          op: "storage.expectFields",
          key,
          version,
          fields,
          contains: options.contains ?? [],
        })
      },
    },
  } satisfies Record<BrowserService, unknown>
  return {
    api,
    complete() {
      if (preview) return Effect.fail(invalid("popup.control"))
      if (phase === "pending") return Effect.fail(invalid("extension.installPrevious"))
      if (phase === "previous") return Effect.fail(invalid("extension.upgrade"))
      if (phase === "upgraded") return Effect.fail(invalid("extension.expectSameId"))
      if (faults.unconfirmed()) return Effect.fail(invalid("fault.expectInjected"))
      settled = true
      return Effect.void
    },
    close() {
      live = false
    },
  }
}

type Uses = Readonly<Record<string, BrowserService>>
type Api = ReturnType<typeof services>["api"]
export type Document = Effect.Success<ReturnType<Api["page"]["open"]>>
export type StorageDriver = Api["storage"]
export type Popup = Api["popup"]
type Resolved<U extends Uses> = { readonly [K in keyof U]: Api[U[K]] }
type ScenarioTarget =
  | {
      readonly target: Shortcut | MenuItem | Panel
      readonly installation?: never
      readonly covers?: never
    }
  | {
      readonly target: InstalledTarget
      readonly installation: Installation
      readonly covers?: readonly (
        | InstalledTarget
        | PanelCommand
        | Pick<Method<unknown, unknown, unknown>, "id" | "from" | "rpc">
      )[]
    }
/** Register a scenario without opening a browser or evaluating its Effect during discovery. */
export function scenario<const U extends Uses>(
  name: string,
  spec: ScenarioTarget & {
    readonly source?: string
    readonly uses: U
    readonly run: (api: Resolved<U>) => Effect.Effect<unknown, unknown, Scope.Scope>
  },
): BrowserScenario {
  const bindings = Object.entries(spec.uses)
  const run: BrowserScenario["run"] = Effect.gen(function* () {
    const execute = yield* Driver
    const { api, complete } = yield* Effect.acquireRelease(
      Effect.sync(() => services(execute, registration)),
      (session) => Effect.sync(() => session.close()),
    )
    // Every binding is checked against BrowserService during registration.
    const resolved = Object.fromEntries(bindings.map(([key, service]) => [key, api[service]]))
    yield* spec.run(resolved as Resolved<U>)
    yield* complete()
  })
  const decoded = decodeScenario({
    id: spec.target.id,
    name,
    layer: "browser",
    ...(spec.source !== undefined && { source: spec.source }),
    ...(spec.installation !== undefined && { installation: spec.installation }),
    ...(spec.covers !== undefined && {
      covers: spec.covers.map((ref) => ("id" in ref ? ref.id : commandId(ref))).sort(),
    }),
    uses: [...new Set(bindings.map(([, service]) => service))].sort(),
    run,
  })
  if (decoded._tag === "None") throw new Error("Invalid browser scenario")
  const registration = decoded.value
  return registration
}
