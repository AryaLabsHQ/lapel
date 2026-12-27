import * as Browser from "@lapeljs/core/browser"
import { Context, Effect } from "effect"
import { automatic, Capture, Panel, Reader } from "./resources.ts"

class Session extends Context.Service<Session, void>()("Session") {}

// @ts-expect-error Startup must provide its own services.
Capture.implement(Effect.service(Session))
// @ts-expect-error Handle startup failures before registering listeners.
Reader.implement(Effect.fail("unhandled"))
// @ts-expect-error Automatic content setup requires an Effect.
Reader.implement(Promise.resolve())
// @ts-expect-error An async function cannot supply a scoped Effect mount.
Panel.mount(async () => {})
// @ts-expect-error Only the Chrome entry point supports automatic injection.
Browser.ContentScript("Reader", automatic)
