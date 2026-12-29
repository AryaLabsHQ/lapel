import { Effect, Option, Schema } from "effect"
import { activateTag } from "../browser/activation.ts"
import { onDeclaredPage, type Sender } from "./channel.ts"

export interface DeferredScript {
  readonly id: string
  readonly file: string
  readonly matches: readonly string[]
  readonly broadAccess?: string
}

interface Injection {
  readonly target: { readonly tabId: number; readonly documentIds: readonly [string] }
  readonly files: readonly [string]
  readonly world: "ISOLATED"
  readonly injectImmediately: true
}

declare const chrome: {
  runtime: {
    readonly id?: string
    onMessage: {
      addListener(
        listener: (
          message: unknown,
          sender: Sender,
          respond: (injected: boolean) => void,
        ) => true | undefined,
      ): void
    }
  }
  scripting: {
    executeScript(injection: Injection): Promise<{ documentId?: string; error?: unknown }[]>
  }
}

const Request = Schema.TaggedStruct(activateTag, { script: Schema.String })
const decode = Schema.decodeUnknownOption(Request, { onExcessProperty: "error" })

function target(script: DeferredScript, sender: Sender): Injection["target"] | undefined {
  const { tab, documentId, documentLifecycle = "active" } = sender
  if (tab?.id === undefined || !documentId || documentLifecycle !== "active") return
  if (!onDeclaredPage(script.matches, script.broadAccess, sender)) return
  return { tabId: tab.id, documentIds: [documentId] }
}

/**
 * Inject a script's packaged full file into the document whose activation asked for it. The request
 * names a script, never a file or an address. A document that navigated away receives nothing.
 */
export function installInjection(scripts: readonly DeferredScript[]): void {
  const { runtime } = chrome
  runtime.onMessage.addListener((message, sender, respond) => {
    if (!runtime.id || sender.id !== runtime.id) return
    const request = decode(message)
    if (Option.isNone(request)) return
    const script = scripts.find(({ id }) => id === request.value.script)
    let address: Injection["target"] | undefined
    try {
      address = script && target(script, sender)
    } catch {
      // A URL that does not parse cannot authorize an injection.
      return
    }
    if (!script || !address) return
    const { tabId, documentIds } = address
    const run = Effect.tryPromise(() =>
      chrome.scripting.executeScript({
        target: { tabId, documentIds },
        files: [script.file],
        world: "ISOLATED",
        injectImmediately: true,
      }),
    ).pipe(
      Effect.map(
        (results) =>
          results.length === 1 &&
          results[0]?.documentId === documentIds[0] &&
          !Object.hasOwn(results[0], "error"),
      ),
      Effect.catch(() => Effect.as(Effect.logError(`Could not inject ${script.id}`), false)),
    )
    Effect.runCallback(run, {
      onExit: (exit) => respond(exit._tag === "Success" && exit.value),
    })
    return true
  })
}
