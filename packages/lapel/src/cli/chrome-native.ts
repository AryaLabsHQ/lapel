import type { Frame, Page } from "playwright"
import type { MenuContext } from "../plan.ts"
import type { Menus } from "./browser-driver.ts"
import { type Display, openDisplay, shortcutKeys } from "./native-display.ts"

export interface NativeDisplay extends Display {
  shortcut(page: Page, id: string, registered: string, expected?: string): Promise<void>
  menu(
    page: Page,
    id: string,
    frame: Frame,
    selector: string,
    kind: MenuContext,
    menus: Menus,
  ): Promise<void>
}

// chrome.commands.getAll() returns localized display text. The private Linux
// profile uses English, while scenarios use manifest keys in any modifier order.
const chromeNames = new Map([
  ["Page Up", "PageUp"],
  ["Page Down", "PageDown"],
  ["Ins", "Insert"],
  ["Del", "Delete"],
  ["Left Arrow", "Left"],
  ["Right Arrow", "Right"],
  ["Up Arrow", "Up"],
  ["Down Arrow", "Down"],
])

function ordered(keys: string) {
  const parts = keys.split("+")
  const key = parts.pop()
  return [...parts.sort(), key].join("+")
}

export function chromeShortcut(id: string, registered: string, expected?: string) {
  const manifest = registered.replace(/[^+]+$/, (name) => chromeNames.get(name) ?? name)
  if (expected !== undefined && ordered(manifest) !== ordered(expected)) {
    throw new Error("Shortcut unavailable")
  }
  return shortcutKeys(id, manifest)
}

export function menuKeys(menus: Menus, id: string, kind: MenuContext, inFrame: boolean) {
  if ((kind === "frame" && !inFrame) || (kind === "page" && inFrame)) {
    throw new Error(`Wrong frame for menu ${id}`)
  }
  // Chrome shows page entries on plain frame content, and frame entries
  // on selected frame text. Registration order determines submenu position.
  const items = menus.filter(
    ({ contexts }) =>
      contexts.includes(kind) ||
      (kind === "frame" && contexts.includes("page")) ||
      (inFrame && contexts.includes("frame")),
  )
  const index = items.findIndex((item) => item.name === id && item.contexts.includes(kind))
  if (index < 0) throw new Error(`Menu unavailable: ${id}`)

  // Inspect ends every menu. A page adds View Source and an embedded
  // document adds two more frame actions in the pinned Chromium build.
  const offset = { selection: 1, page: 2, frame: 4 }[kind]
  const submenu = items.length > 1 ? ["Right", "Home", ...Array<string>(index).fill("Down")] : []
  return ["End", ...Array<string>(offset).fill("Up"), ...submenu, "Return"]
}

// The keyboard offsets above apply only to plain content. Check the actual
// point, including descendants of a selected block, before opening the menu.
function menuPosition(element: Element, kind: MenuContext) {
  const bounds = element.getBoundingClientRect()
  let x = bounds.x + bounds.width / 2
  let y = bounds.y + bounds.height / 2
  const selection = getSelection()
  if (selection && !selection.isCollapsed && selection.containsNode(element, true)) {
    if (kind !== "selection") throw new Error("Unexpected text selection")
    const rect = Array.from(selection.getRangeAt(0).getClientRects()).find(
      (rect) => rect.width && rect.height,
    )
    if (!rect) throw new Error("Selection is not visible")
    x = rect.x + Math.min(8, rect.width / 2)
    y = rect.y + rect.height / 2
  } else if (kind === "selection") {
    throw new Error("Select text before opening its menu")
  }
  const hit = document.elementFromPoint(x, y)
  if (
    !hit ||
    !element.contains(hit) ||
    hit.closest(
      "a[href], img, video, audio, canvas, button, input, textarea, select, [contenteditable], object, embed, iframe",
    )
  ) {
    throw new Error("Native menus require a plain text target")
  }
  return { x: x - bounds.x - element.clientLeft, y: y - bounds.y - element.clientTop }
}

export async function openNative(): Promise<NativeDisplay> {
  const display = await openDisplay()
  return {
    ...display,
    async shortcut(page, id, registered, expected) {
      const sequence = chromeShortcut(id, registered, expected)
      await page.bringToFront()
      await display.keys(sequence)
    },
    async menu(page, id, frame, selector, kind, menus) {
      if (frame.page() !== page) throw new Error(`Wrong page for menu ${id}`)
      const sequence = menuKeys(menus, id, kind, frame !== page.mainFrame())
      await page.bringToFront()
      const target = frame.locator(selector)
      await target.scrollIntoViewIfNeeded()
      const position = await target.evaluate(menuPosition, kind)
      await target.click({ button: "right", position })
      await Bun.sleep(150)
      await display.keys(...sequence)
    },
  }
}
