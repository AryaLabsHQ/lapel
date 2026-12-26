import { Data, Effect, Schema, type Scope } from "effect"
import type { Command, ContextMenu } from "../browser/index.ts"
import { type Storage as LocalStorage, storageCodec } from "../chrome/storage.ts"
import type { Resource } from "../resource.ts"
import { type BrowserService, BrowserStep } from "./protocol.ts"
import { BrowserScenario, Driver, type Execute } from "./session.ts"

export const Page = "page" as const
export const Keyboard = "keyboard" as const
export const Clipboard = "clipboard" as const
export const Storage = "storage" as const
export const Menu = "menu" as const
export const Popup = "popup" as const
export const Background = "background" as const

type Shortcut = ReturnType<typeof Command>
type MenuItem = ReturnType<typeof ContextMenu> & { readonly shortcut?: never }
type Panel = Resource<void> & { readonly commands: unknown }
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

const decodeStep = Schema.decodeUnknownEffect(BrowserStep, { onExcessProperty: "error" })

function services(execute: Execute) {
  let live = true
  let busy = false
  let document = 0

  function send(step: BrowserStep | FieldRequest, current?: number) {
    return Effect.suspend(() => {
      const operation = step.op
      if (!live) return Effect.fail(new ScenarioError({ operation, reason: "Closed" }))
      if (busy) return Effect.fail(new ScenarioError({ operation, reason: "Busy" }))
      if (current !== undefined && document !== current)
        return Effect.fail(new ScenarioError({ operation, reason: "StaleDocument" }))
      busy = true
      return decodeStep(step).pipe(
        Effect.mapError((cause) => new ScenarioError({ operation, reason: "InvalidStep", cause })),
        Effect.flatMap((request) =>
          execute(request).pipe(
            Effect.mapError(
              (cause) => new ScenarioError({ operation, reason: "DriverFailed", cause }),
            ),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            busy = false
          }),
        ),
      )
    })
  }

  function load(op: "page.open" | "page.navigate", { html }: Request<"page.open">) {
    return send({ op, html }).pipe(
      Effect.map(() => {
        const current = ++document
        const locate =
          (op: "page.selectText" | "page.click" | "page.expectAttached" | "page.expectAbsent") =>
          (selector: string, options: Frame = {}) =>
            send({ ...options, op, selector }, current)
        return {
          selectText: locate("page.selectText"),
          click: locate("page.click"),
          expectAttached: locate("page.expectAttached"),
          expectAbsent: locate("page.expectAbsent"),
        }
      }),
    )
  }

  const api = {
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
      open: (popup: Panel) => send({ op: "popup.open", popup: popup.id }),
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
      expect: <A>(store: Store<A>, expected: NoInfer<A>) => {
        const { key, encode } = store[storageCodec]
        return encode(expected).pipe(
          Effect.flatMap((record) => send({ op: "storage.expect", key, record })),
        )
      },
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
    close() {
      live = false
    },
  }
}

type Uses = Readonly<Record<string, BrowserService>>
type Api = ReturnType<typeof services>["api"]
type Resolved<U extends Uses> = { readonly [K in keyof U]: Api[U[K]] }
/** Register a scenario without opening a browser or evaluating its Effect during discovery. */
export function scenario<const U extends Uses>(
  name: string,
  spec: {
    readonly target: Shortcut | MenuItem | Panel
    readonly source?: string
    readonly uses: U
    readonly run: (api: Resolved<U>) => Effect.Effect<void, unknown, Scope.Scope>
  },
): BrowserScenario {
  const bindings = Object.entries(spec.uses)
  const run = Effect.gen(function* () {
    const execute = yield* Driver
    const { api } = yield* Effect.acquireRelease(
      Effect.sync(() => services(execute)),
      (session) => Effect.sync(() => session.close()),
    )
    // Every binding is checked against BrowserService during registration.
    const resolved = Object.fromEntries(bindings.map(([key, service]) => [key, api[service]]))
    yield* spec.run(resolved as Resolved<U>)
  })
  return Schema.decodeUnknownSync(BrowserScenario)({
    id: spec.target.id,
    name,
    layer: "browser",
    ...(spec.source !== undefined && { source: spec.source }),
    uses: [...new Set(bindings.map(([, service]) => service))].sort(),
    run,
  })
}
