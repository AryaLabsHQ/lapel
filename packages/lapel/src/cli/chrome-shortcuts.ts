import type { BrowserContext, CDPSession } from "playwright"
import { Refused } from "../testing/protocol.ts"
import { observe } from "./chrome-target.ts"

const settings = "chrome://extensions/shortcuts"

/** Chrome's own shortcut settings. Look only at which targets exist, never into the page. */
export function shortcutSettings(context: BrowserContext) {
  const browser = context.browser()
  let before: boolean | undefined

  async function within<A>(use: (session: CDPSession, open: string[]) => Promise<A>) {
    if (!browser) throw new Error("Browser unavailable")
    const session = await browser.newBrowserCDPSession()
    try {
      const { targetInfos } = await session.send("Target.getTargets")
      return await use(
        session,
        targetInfos.flatMap(({ type, url, targetId }) =>
          type === "page" && url === settings ? [targetId] : [],
        ),
      )
    } finally {
      await session.detach()
    }
  }

  return {
    /** Record whether the settings are open just before a named popup click. */
    async mark() {
      before = await within(async (_, open) => open.length > 0)
    },
    /** Pass only if the settings are open now and were not before the latest named click. */
    async expectOpened() {
      if (before === undefined)
        throw new Refused("Name the popup command that opens the shortcut settings.")
      if (before) throw new Error("The shortcut settings were already open")
      await observe(() => within(async (_, open) => open.length > 0))
      return { changed: !before }
    },
    async close() {
      before = undefined
      // Chrome still lists a page that is closing, and refuses to close it twice. Only its
      // absence counts, so a refused request is not an error of its own.
      await observe(() =>
        within(async (session, open) => {
          for (const targetId of open)
            await session.send("Target.closeTarget", { targetId }).catch(() => undefined)
          return open.length === 0
        }),
      )
    },
  }
}
