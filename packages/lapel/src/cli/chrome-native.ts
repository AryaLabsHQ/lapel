import type { Frame, Page } from "playwright"
import type { MenuContext } from "../plan.ts"
import type { Menus } from "./browser-driver.ts"
import { type Display, openDisplay, shortcutKeys } from "./native-display.ts"

export interface NativeDisplay extends Display {
  shortcut(page: Page, id: string, keys: string): Promise<void>
  menu(
    page: Page,
    id: string,
    frame: Frame,
    selector: string,
    kind: MenuContext,
    menus: Menus,
  ): Promise<void>
}

async function focus(page: Page) {
  await page.bringToFront()
  await page.waitForFunction(() => document.hasFocus(), undefined, { timeout: 3000 })
}

export async function openNative(): Promise<NativeDisplay> {
  const display = await openDisplay()
  return {
    ...display,
    async shortcut(page, id, keys) {
      const sequence = shortcutKeys(id, keys)
      await focus(page)
      await display.keys(sequence)
    },
    async menu(page, id, frame, selector, kind, menus) {
      if (
        frame.page() !== page ||
        (kind !== "selection" && (frame === page.mainFrame()) !== (kind === "page"))
      ) {
        throw new Error(`Wrong frame for menu ${id}`)
      }
      // Chrome also exposes frame entries when selecting text in an iframe.
      // The worker registers menus in plan order, which determines the submenu.
      const items = menus.filter(
        ({ contexts }) =>
          contexts.includes(kind) || (frame !== page.mainFrame() && contexts.includes("frame")),
      )
      const index = items.findIndex((item) => item.name === id && item.contexts.includes(kind))
      if (index < 0) throw new Error(`Menu unavailable: ${id}`)
      await focus(page)
      const target = frame.locator(selector)
      const position = await target.evaluate((element, kind) => {
        const selection = getSelection()
        if (!selection || selection.isCollapsed || !selection.containsNode(element, true)) {
          if (kind === "selection") throw new Error("Select text before opening its menu")
          return undefined
        }
        if (kind !== "selection") throw new Error("Unexpected text selection")
        // Right-click inside the selected text even for full-width block elements.
        const rect = Array.from(selection.getRangeAt(0).getClientRects()).find(
          (rect) => rect.width && rect.height,
        )
        if (!rect) throw new Error("Selection is not visible")
        const bounds = element.getBoundingClientRect()
        return {
          x: rect.x - bounds.x - element.clientLeft + Math.min(8, rect.width / 2),
          y: rect.y - bounds.y - element.clientTop + rect.height / 2,
        }
      }, kind)
      await target.click({ button: "right", ...(position && { position }) })
      // Inspect ends every menu. A page adds View Source and an embedded
      // document adds two more frame actions in the pinned Chromium build.
      const offset = { selection: 1, page: 2, frame: 4 }[kind]
      const submenu =
        items.length > 1 ? ["Right", "Home", ...Array<string>(index).fill("Down")] : []
      await Bun.sleep(150)
      await display.keys("End", ...Array<string>(offset).fill("Up"), ...submenu, "Return")
    },
  }
}
