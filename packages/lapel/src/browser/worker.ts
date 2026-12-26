import { Effect } from "effect"
import type { CommandPlan } from "../plan.ts"
import { dispatchContent } from "./dispatch.ts"

export function installWorker(commands: readonly CommandPlan[]): void {
  const routes = new Map(commands.map((command) => [command.name, command]))
  chrome.commands.onCommand.addListener((name, tab) => {
    const command = routes.get(name)
    if (!command) return

    Effect.runFork(
      dispatchContent(tab?.id, command, null).pipe(
        Effect.catch((error) =>
          Effect.logError("Command failed", {
            command: name,
            action: error.action,
            reason: error._tag === "TransportError" ? error.stage : error._tag,
          }),
        ),
      ),
    )
  })
}
