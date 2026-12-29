import { Cause, Data, Duration, Effect, Schema, type Scope } from "effect"
import type { Command, ContextMenu } from "../browser/index.ts"
import { type StorageArea, type Storage as LocalStorage, storageCodec } from "../chrome/storage.ts"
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
import {
  type BrowserService,
  BrowserStep,
  type Installation,
  isFixturePage,
  type Refusal,
} from "./protocol.ts"
import { BrowserScenario, Driver, type Execute } from "./session.ts"

export type { Fault } from "./fixture-session.ts"
export type { Installation, Refusal } from "./protocol.ts"

export const Page = "page" as const
export const Network = "fixture" as const
export const Keyboard = "keyboard" as const
export const Clipboard = "clipboard" as const
export const Storage = "storage" as const
export const Menu = "menu" as const
export const Popup = "popup" as const
/** Drive the extension's Chrome new tab page. */
export const NewTab = "newTab" as const
export const Background = "background" as const
export const Extension = "extension" as const
/** Inject storage and reply faults into the installed worker. */
export const Faults = "fault" as const
/** Control timers and time in the installed worker. */
export const Clock = "clock" as const

type Shortcut = ReturnType<typeof Command>
type MenuItem = ReturnType<typeof ContextMenu> & { readonly shortcut?: never }
type Panel = Resource<void> & { readonly commands: unknown; readonly surface?: never }
type NewTabPage = Resource<void> & { readonly surface: "newtab" }
type Script = Resource<ScriptRegistration> & { readonly matches: readonly string[] }
type Worker = Resource<void> & { readonly [methods]: Readonly<Record<string, unknown>> }
type InstalledTarget = Panel | NewTabPage | Worker | Script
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
type Area = { readonly area?: StorageArea }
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
  readonly detail?: Refusal
}> {
  override get message() {
    return this.detail ?? ""
  }
}

const strict = { onExcessProperty: "error" } as const
const decodeStep = Schema.decodeUnknownEffect(BrowserStep, strict)
const decodeScenario = Schema.decodeUnknownOption(BrowserScenario, strict)
const invalid = (operation: Step, detail?: Refusal) =>
  new ScenarioError({ operation, reason: "InvalidStep", ...(detail && { detail }) })
const inArea = ({ area }: Area) => (area && area !== "local" ? { area } : {})

const unavailable = "This operation is not available at this point of the scenario."
const installedOnly: ReadonlySet<Step> = new Set<Step>([
  "extension.installPrevious",
  "extension.upgrade",
  "extension.expectSameId",
  "fixture.expectPending",
  "fixture.service",
  "fixture.disconnect",
  "fixture.reconnect",
  "clock.pause",
  "clock.advance",
  "clock.resume",
  "fault.refuseWrite",
  "fault.storageUnavailable",
  "fault.dropReply",
  "fault.holdReply",
  "fault.expectInjected",
  "fault.recover",
  "page.expectActive",
  "page.history",
  "page.fetch",
  "page.permission",
  "page.viewport",
  "page.media",
  "page.time",
  "page.control",
  "page.expectScript",
  "page.expectAction",
  "popup.control",
  "popup.expectAction",
  "storage.corrupt",
  "storage.checkpoint",
  "storage.expectUnchanged",
])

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
  const tabs = new Set<number>()
  let nextTab = 0

  function refusal(step: BrowserStep): Refusal | undefined {
    const when = (ok: boolean, why: Refusal = unavailable) => (ok ? undefined : why)
    if (!installation && installedOnly.has(step.op))
      return "This operation requires an installed scenario."
    if (phase === "pending") return when(step.op === "extension.installPrevious")
    if (step.op === "popup.control" || step.op === "page.control") {
      const { control } = step
      if ("command" in control) {
        if (preview || phase === "previous") return unavailable
        const owner = control.command.split("/")[0]
        if (!owner || (step.op === "popup.control" ? owner !== popup?.id : !scripts.has(owner)))
          return unavailable
      }
    }
    switch (step.op) {
      case "extension.installPrevious":
        return unavailable
      case "extension.upgrade":
        if (tabs.size) return "Close every new tab before upgrading."
        return when(phase === "previous" && !preview)
      case "extension.expectSameId":
        return when(phase === "upgraded")
      case "page.open":
      case "page.navigate":
        if (!installation)
          return when(
            step.url === undefined,
            "Only an installed scenario can set a fixture url or responses.",
          )
        if (popup) return "Close the popup first."
        return when(
          (step.op === "page.open" ? document === undefined : document !== undefined) &&
            isFixturePage(step, installation),
        )
      case "fixture.expectPending":
        return when(
          online !== false && !!installation?.origins.includes(new URL(step.route.url).origin),
        )
      case "fixture.service":
        return when(!!installation?.origins.includes(new URL(step.route.url).origin))
      case "fixture.disconnect":
      case "fixture.reconnect":
        return when(online !== (step.op === "fixture.reconnect"))
      case "clock.pause":
      case "clock.advance":
      case "clock.resume":
        return when(phase !== "previous" && paused === (step.op !== "clock.pause"))
      case "fault.refuseWrite":
      case "fault.storageUnavailable":
      case "fault.dropReply":
      case "fault.holdReply":
      case "fault.expectInjected":
      case "fault.recover":
        return when(phase !== "previous")
      case "page.expectActive":
        return when(!!document, "Open a fixture page with page.open first.")
      case "page.history":
      case "page.fetch":
        if (!document) return "Open a fixture page with page.open first."
        if (new URL(step.url).origin !== origin) return unavailable
        return when(step.op === "page.fetch" || !popup, "Close the popup first.")
      case "page.permission":
        if (popup) return "Close the popup first."
        return when(!!document && !!origin?.startsWith("https://"))
      case "page.viewport":
      case "page.media":
      case "page.time":
      case "page.control":
        if (!document) return "Open a fixture page with page.open first."
        return when(!popup, "Close the popup first.")
      case "popup.open":
        if (!installation) return
        if (!document) return "Open a fixture page with page.open first."
        return when(!popup, "Close the popup first.")
      case "popup.control": {
        if (!popup) return "Open the popup first."
        const { control } = step
        if (control.kind === "preview") return when(!preview, "End the popup preview first.")
        return when(control.kind !== "endPreview" || preview)
      }
      case "popup.close":
      case "popup.click":
      case "popup.expectText":
        if (!installation) return
        if (!popup) return "Open the popup first."
        return when(!preview, "End the popup preview first.")
      case "popup.expectAction":
        if (!popup) return "Open the popup first."
        if (preview) return "End the popup preview first."
        return when(phase !== "previous")
      case "page.expectScript":
      case "page.expectAction":
        if (!document) return "Open a fixture page with page.open first."
        if (popup) return "Close the popup first."
        return when(phase !== "previous")
      case "newTab.open":
        return when(!popup, "Close the popup first.")
      case "newTab.click":
      case "newTab.fill":
      case "newTab.expectText":
      case "newTab.expectAttached":
      case "newTab.expectAbsent":
      case "newTab.reload":
      case "newTab.close":
        return when(tabs.has(step.token), "This new tab is not open.")
      default:
        return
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
          const refused = refusal(request)
          if (refused) return Effect.fail(invalid(operation, refused))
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
                if (request.op === "newTab.open") tabs.add(request.token)
                if (request.op === "newTab.close") tabs.delete(request.token)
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

  function tabApi(token: number) {
    const element =
      (op: "newTab.click" | "newTab.expectAttached" | "newTab.expectAbsent") =>
      (selector: string) =>
        send({ op, token, selector })
    return {
      click: element("newTab.click"),
      fill: (selector: string, value: string) =>
        send({ op: "newTab.fill", token, selector, value }),
      expectText: (selector: string, text: string, options: Match = {}) =>
        send({ ...options, op: "newTab.expectText", token, selector, text }),
      expectAttached: element("newTab.expectAttached"),
      expectAbsent: element("newTab.expectAbsent"),
      reload: () => send({ op: "newTab.reload", token }),
      close: () => send({ op: "newTab.close", token }),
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
    newTab: {
      /** Open the extension's page through chrome://newtab. Each call opens another tab. */
      open: (page: NewTabPage) =>
        Effect.gen(function* () {
          const token = ++nextTab
          yield* send({ op: "newTab.open", newTab: page.id, token })
          return tabApi(token)
        }),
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
      expectAll: (values: Schema.JsonObject, options: Area = {}) =>
        send({ ...inArea(options), op: "storage.expectAll", values }),
      expectAbsent: (key: string, options: Area = {}) =>
        send({ ...inArea(options), op: "storage.expectAbsent", key }),
      seed: (values: Schema.JsonObject, options: Area = {}) =>
        send({ ...inArea(options), op: "storage.seed", values }),
      corrupt: corruptApi(send),
      expectRaw: (
        key: string,
        path: Request<"storage.expectRaw">["path"],
        expected: Schema.Json,
        options: Area = {},
      ) => send({ ...inArea(options), op: "storage.expectRaw", key, path, expected }),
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
          yield* send({ ...inArea(store), op: "storage.expect", key, record })
        }),
      /** Match selected primitive fields of the stored JSON, allowing dynamic sibling values. */
      expectFields: <A extends object>(
        store: Store<A>,
        fields: Fields<NoInfer<A>>,
        options: { readonly contains?: readonly StringKey<NoInfer<A>>[] } = {},
      ) => {
        const { key, version } = store[storageCodec]
        return send({
          ...inArea(store),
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
/** One open new tab. Its handle keeps working across reload. */
export type NewTabDocument = Effect.Success<ReturnType<Api["newTab"]["open"]>>
type Resolved<U extends Uses> = { readonly [K in keyof U]: Api[U[K]] }
type ScenarioTarget =
  | {
      readonly target: Shortcut | MenuItem | Panel | NewTabPage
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
