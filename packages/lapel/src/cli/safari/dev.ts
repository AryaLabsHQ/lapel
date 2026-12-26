import type { DevSession } from "../dev/session.ts"
import { openSafari } from "./extension.ts"
import { safariFixture } from "./fixture.ts"
import type { launchSafari } from "./launch.ts"

export async function safariDev(
  traces: DevSession["traces"],
  launch?: typeof launchSafari,
): Promise<DevSession> {
  const extension = await openSafari(launch)
  const ended = Promise.withResolvers<void>()
  let busy = false
  let probe: Promise<void> | undefined
  // SafariDriver can outlive its last window. An idle watcher must not keep
  // advertising a current build if the automation session has disappeared.
  const timer = setInterval(() => {
    if (busy || probe) return
    probe = extension.safari
      .send("GET", "/window/handles")
      .then((handles) => {
        if (!Array.isArray(handles) || !handles.length) ended.resolve()
      }, ended.resolve)
      .finally(() => {
        probe = undefined
      })
  }, 3000)
  extension.closed.then(() => {
    if (!busy) ended.resolve()
  })
  return {
    traces,
    run: safariFixture,
    closed: ended.promise,
    loader: {
      async install(path) {
        // Let a failed install reach the dev error channel even if its
        // teardown causes the child to exit in the middle of this request.
        busy = true
        try {
          await probe
          return await extension.install(path)
        } finally {
          busy = false
        }
      },
    },
    async [Symbol.asyncDispose]() {
      clearInterval(timer)
      await probe
      await extension[Symbol.asyncDispose]()
    },
  }
}
