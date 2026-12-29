import { afterEach, expect, test } from "bun:test"
import { Action } from "@lapeljs/core"
import * as Test from "@lapeljs/core/browser/testing"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

const original = Object.getOwnPropertyDescriptor(globalThis, "chrome")
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "chrome", original)
  else Reflect.deleteProperty(globalThis, "chrome")
})

type Listener = (
  message: unknown,
  sender: Chrome.Sender,
  respond: (reply: unknown) => void,
) => true | undefined
const extension = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

/** Chrome's side of a real worker. An unclaimed message resolves to undefined. */
function platform() {
  const listeners = new Set<Listener>()
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      runtime: {
        id: extension,
        getManifest: () => ({ action: { default_popup: "popup.html" } }),
        getURL: (file: string) => `chrome-extension://${extension}/${file}`,
        onMessage: {
          addListener: (listener: Listener) => listeners.add(listener),
          removeListener: (listener: Listener) => listeners.delete(listener),
        },
      },
    },
  })
  return (message: unknown, sender: Chrome.Sender) =>
    Effect.promise(
      () =>
        new Promise<unknown>((respond) => {
          if (![...listeners].some((listener) => listener(message, sender, respond)))
            respond(undefined)
        }),
    )
}

const Message = UiSchema.TaggedEnum({ Clicked: {}, Answered: { text: Schema.String } })
const answer = { success: Schema.String }

function declare(matches: readonly string[], broadAccess?: string) {
  const page = { entry: "./overlay.ts", injection: "automatic", world: "isolated" } as const
  const Asking = Chrome.Overlay("Asking", {
    ...page,
    matches,
    runAt: "document_idle",
    ...(broadAccess !== undefined && { broadAccess }),
  })
  const Elsewhere = Chrome.Overlay("Elsewhere", {
    ...page,
    matches: ["https://elsewhere.test/*"],
    runAt: "document_idle",
  })
  const Panel = Chrome.Popup("Panel", { title: "Panel", entry: "./panel.ts" })
  const Background = Chrome.Worker("Background", {
    entry: "./worker.ts",
    actions: {
      Own: Action.make({ from: [Asking], ...answer }),
      Shared: Action.make({ from: [Panel, Asking], ...answer }),
      Closed: Action.make({ from: [Elsewhere], ...answer }),
    },
  })
  const ofSender = {
    uses: { sender: Chrome.sender },
    run: ({ sender }: { readonly sender: Chrome.Sender }) => Effect.succeed(sender.url ?? ""),
  }
  const implementation = Background.implement({
    actions: {
      Own: {
        ...ofSender,
        authorize: (sender) =>
          sender.frameId === 0 &&
          sender.tab?.id !== undefined &&
          sender.documentLifecycle === "active",
      },
      Shared: ofSender,
      Closed: ofSender,
    },
  })
  return { Asking, Background, implementation }
}

function asking(
  Asking: ReturnType<typeof declare>["Asking"],
  action: ReturnType<typeof declare>["Background"]["Own"],
) {
  const commands = Asking.commands(
    Message,
    {
      Ask: {
        uses: { ask: action },
        run: ({ ask }) =>
          ask().pipe(
            Effect.catch((error) => Effect.succeed(error._tag)),
            Effect.map((text) => Message.Answered({ text })),
          ),
      },
    },
    { onDefect: () => Message.Answered({ text: "defect" }) },
  )
  const component = Html.component({ name: "Asking", model: Schema.String, message: Message }).make(
    {
      init: () => "",
      update: { Clicked: ($) => $.run(commands.Ask.make()), Answered: (_, { text }) => text },
      view: (h) => h.button.on("click", Message.Clicked()).children("Ask"),
    },
  )
  return Asking.implement({
    mount: { type: "shadow", host: "asking-overlay", root: "asking" },
    commands,
    component,
  })
}

for (const [pattern, url, broadAccess] of [
  ["https://example.test/*", "https://example.test/"],
  ["*://*.fixture.test/read/*", "https://fixture.test/read/"],
  ["<all_urls>", "https://example.test/", "Every page can be read"],
  ["file:///*", "file:///", "Local files can be read"],
] as const) {
  test(`a real worker accepts the call of an overlay on ${pattern}`, () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const deliver = platform()
          const { Asking, Background, implementation } = declare([pattern], broadAccess)
          const real = Test.workerHost(Background, implementation)
          yield* real.setup
          let sent: Chrome.Sender | undefined
          // Hand what the fixture sends to the real worker, with the sender the fixture reports.
          const relay = yield* Test.worker(Background, {
            Own: (_, sender) => {
              sent = sender
              return real
                .from((request) => deliver(request, sender))
                .call(Background.Own)
                .pipe(Effect.orDie)
            },
          })
          const app = yield* Test.overlay(asking(Asking, Background.Own), { bindings: [relay] })
          yield* app.play.click("Ask")
          expect(app.play.root.model()).toBe(url)
          expect(sent).toMatchObject({
            id: extension,
            url,
            frameId: 0,
            documentLifecycle: "active",
            tab: { id: 1, url, incognito: false },
          })

          const refused = yield* Effect.flip(
            real.from((request) => deliver(request, sent ?? {})).call(Background.Closed),
          )
          expect(refused).toMatchObject({ _tag: "TransportError", stage: "reply" })
        }),
      ),
    ))
}

test("an overlay that isn't a listed caller can't be mounted over the action", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { Asking, Background } = declare(["https://example.test/*"])
        const error = yield* Effect.flip(
          Test.overlay(asking(Asking, Background.Closed), {
            bindings: [Test.action(Background.Closed, () => Effect.succeed("unreachable"))],
          }),
        )
        expect(error).toMatchObject({ _tag: "PlanError", details: { code: "LAPEL_ACTION_CALLER" } })
      }),
    ),
  ))

test("an action the popup may also call is still sent as the popup", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { Asking, Background } = declare(["https://example.test/*"])
        const fixture = yield* Test.worker(Background, {
          Shared: (_, sender) => Effect.succeed(sender.url ?? ""),
        })
        const app = yield* Test.overlay(asking(Asking, Background.Shared), { bindings: [fixture] })
        yield* app.play.click("Ask")
        expect(app.play.root.model()).toBe(`chrome-extension://${extension}/popup.html`)
      }),
    ),
  ))
