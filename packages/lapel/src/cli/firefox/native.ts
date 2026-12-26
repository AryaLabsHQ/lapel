import { Schema } from "effect"
import { type BrowserStep, matchesStorage } from "../../testing/protocol.ts"
import type { ScenarioDriver } from "../browser-driver.ts"
import { shortcutKeys } from "../native-display.ts"
import type { Firefox } from "./launch.ts"
import { observe, openPage, Point } from "./page.ts"

export { openPage }

const Windows = Schema.Struct({
  contexts: Schema.Array(Schema.Struct({ context: Schema.String, url: Schema.String })),
})

// BiDi exposes Firefox's own windows under moz:scope=chrome. The browser UI
// and the installed extension stay in separate processes. Use Firefox's
// WebDriver actor to read the real popup, which is absent from the tab tree.
export async function controls(firefox: Firefox, id: string) {
  const display = firefox.display
  if (!display) throw new Error("Firefox UI requires a private display")
  const { contexts } = Schema.decodeUnknownSync(Windows)(
    await firefox.send("browsingContext.getTree", { "moz:scope": "chrome" }),
  )
  const windows = contexts.filter((w) => w.url === "chrome://browser/content/browser.xhtml")
  const window = windows[0]
  if (!window || windows.length !== 1) throw new Error("Expected one Firefox browser window")
  const widget = id.toLowerCase().replace(/[^a-z0-9_-]/g, "_")
  const button = JSON.stringify(`${widget}-browser-action`)
  const ui = (expression: string) =>
    firefox.evaluate(
      window.context,
      `(async () => {
    const extension = WebExtensionPolicy.getByID(${JSON.stringify(id)})?.extension
    if (!extension || extension.baseURL !== ${JSON.stringify(`${firefox.origin}/`)})
      throw new Error("Firefox extension identity changed")
    const popup = [...extension.views].find(v => v.viewType === "popup" && v.isTopContext &&
      v.uri.spec === extension.baseURL + "popup.html" &&
      v.browsingContext?.embedderElement?.closest("panel")?.state === "open")
    return (${expression})
  })()`,
    )
  const storage = (expression: string) =>
    ui(`(async()=>{
    if (!extension.hasPermission("storage")) return null
    const {ExtensionStorageIDB:db} = ChromeUtils.importESModule("resource://gre/modules/ExtensionStorageIDB.sys.mjs")
    const store = await db.open(db.getStoragePrincipal(extension))
    try { return await (${expression}) } finally { store.close() }
  })()`)
  const hasPopup = async () => (await ui("!!popup")) === true
  let registered = false
  return {
    display,
    hasPopup,
    async openPopup() {
      if (await hasPopup()) throw new Error("Firefox popup already open")
      await ui(`CustomizableUI.addWidgetToArea(${button},CustomizableUI.AREA_NAVBAR)`)
      await observe(
        "Firefox toolbar button",
        async () => (await ui(`document.getElementById(${button})?.checkVisibility()`)) === true,
      )
      const { x, y } = Schema.decodeUnknownSync(Point)(
        await ui(`(()=>{
        const el = document.getElementById(${button})
        const r = el.getBoundingClientRect()
        const x = r.x + r.width/2, y = r.y + r.height/2
        if (!el.contains(document.elementFromPoint(x,y))) throw new Error("Firefox button obscured")
        return { x: Math.round(mozInnerScreenX+x), y: Math.round(mozInnerScreenY+y) }
      })()`),
      )
      await display.click(x, y, 1)
      await observe("Firefox action popup", hasPopup)
    },
    async closePopup() {
      if (!(await hasPopup())) throw new Error("No Firefox action popup")
      await display.keys("Escape")
      await observe("Firefox popup close", async () => !(await hasPopup()))
    },
    async popup(expression: string) {
      if (!registered) {
        // Firefox 153 passes a session ID. Later releases pass the session itself.
        await ui(`(()=>{
          const {session} = ChromeUtils.importESModule("chrome://remote/content/components/RemoteAgent.sys.mjs").RemoteAgent.webDriverBiDi
          const api = ChromeUtils.importESModule("chrome://remote/content/shared/webdriver/Session.sys.mjs")
          const actor = ChromeUtils.importESModule("chrome://remote/content/marionette/actors/MarionetteCommandsParent.sys.mjs")
          actor.registerCommandsActor(api.getWebDriverSessionById ? session.id : session)
        })()`)
        registered = true
      }
      return ui(`(()=>{
        if (!popup) throw new Error("No Firefox action popup")
        return popup.browsingContext.currentWindowGlobal.getActor("MarionetteCommands")
          .executeScript(${JSON.stringify(`return (${expression})`)}, [], {})
      })()`)
    },
    async clickPopup(target: unknown) {
      // Let WebDriver click the exact live element. On X11 Firefox grabs the
      // pointer for panels, so a screen click can dismiss an open popup.
      await ui(`(()=>{
        const {session}=ChromeUtils.importESModule("chrome://remote/content/components/RemoteAgent.sys.mjs").RemoteAgent.webDriverBiDi
        const actor=popup.browsingContext.currentWindowGlobal.getActor("MarionetteCommands")
        return actor.clickElement(${JSON.stringify(target)},session.capabilities)
      })()`)
    },
    async clearStorage() {
      await storage("store.clear()")
    },
    async readStorage(key: string) {
      const name = JSON.stringify(key)
      return storage(`(await store.get(${name}))[${name}]`)
    },
    async shortcut(command: string, keys?: string) {
      const bound = await ui(
        `(await extension.shortcuts.allCommands()).find(c=>c.name===${JSON.stringify(command)})?.shortcut`,
      )
      if (typeof bound !== "string" || !bound || (keys !== undefined && bound !== keys))
        throw new Error("Firefox shortcut unavailable")
      await display.keys(shortcutKeys(command, bound))
    },
    async menu(menu: string, x: number, y: number) {
      const item = `document.getElementById(${JSON.stringify(`${widget}-menuitem-_${menu}`)})`
      const list = 'document.getElementById("contentAreaContextMenu")'
      await display.click(x, y, 3)
      await observe(
        "Firefox menu item",
        async () => (await ui(`${list}.state === "open" && ${list}.contains(${item})`)) === true,
      )
      // Firefox appends extension items last. In a selected frame both frame
      // and selection entries can apply, so Firefox puts them in a submenu.
      await display.keys("End")
      await observe(
        "Firefox extension menu",
        async () =>
          (await ui(`${list}.querySelector('[_moz-menuactive="true"]')?.contains(${item})`)) ===
          true,
      )
      if (await ui(`${item}.parentElement !== ${list}`)) {
        await display.keys("Right")
        await observe(
          "Firefox submenu",
          async () => (await ui(`${item}.parentElement.state === "open"`)) === true,
        )
        const index = Schema.decodeUnknownSync(Schema.Int)(
          await ui(
            `[...${item}.parentElement.children].filter(el => el.localName === "menuitem" && !el.disabled && !el.hidden).indexOf(${item})`,
          ),
        )
        if (index < 0) throw new Error("Firefox menu entry unavailable")
        await display.keys("Home", ...Array<string>(index).fill("Down"))
      }
      await observe(
        "Firefox menu selection",
        async () =>
          (await ui(
            `${item}.matches('[_moz-menuactive="true"]') && ${item}.checkVisibility() && !${item}.disabled`,
          )) === true,
      )
      await display.keys("Return")
      await observe(
        "Firefox menu dismissal",
        async () => (await ui(`${list}.state==="closed"`)) === true,
      )
    },
    async terminate() {
      if ((await ui("extension.backgroundState")) !== "running")
        throw new Error("Firefox background inactive")
      await ui("extension.terminateBackground()")
      await observe(
        "event page stop",
        async () => (await ui("extension.backgroundState")) === "stopped",
      )
    },
    running: () =>
      observe(
        "event page start",
        async () => (await ui("extension.backgroundState")) === "running",
      ),
  }
}

function popupTarget(step: Extract<BrowserStep, { op: "popup.click" | "popup.expectText" }>) {
  const el = document.querySelector(step.selector)
  if (document.readyState !== "complete" || !(el instanceof HTMLElement) || !el.checkVisibility())
    return false
  if (step.op === "popup.expectText")
    return step.contains ? el.textContent?.includes(step.text) : el.textContent === step.text
  if (el.matches(':disabled, [aria-disabled="true"]')) return false
  return el
}

export async function scenario(firefox: Firefox, id: string): Promise<ScenarioDriver> {
  const ui = await controls(firefox, id)
  await ui.clearStorage()
  await ui.display.clear()
  let page: Awaited<ReturnType<typeof openPage>> | undefined
  return {
    async [Symbol.asyncDispose]() {
      try {
        if (await ui.hasPopup()) await ui.closePopup()
      } finally {
        await page?.[Symbol.asyncDispose]()
      }
    },
    async step(step): Promise<number | undefined> {
      if (step.op === "page.open") {
        if (page) throw new Error("Fixture already open")
        page = await openPage(firefox, step.html)
        return
      }
      if (!page) throw new Error("Expected Firefox fixture page")
      await page.verify()
      switch (step.op) {
        case "page.navigate":
          await page.navigate(step.html)
          return
        case "page.selectText":
          await page.locate(step)
          return
        case "page.expectAttached":
        case "page.expectAbsent":
          return page.probe(step)
        case "page.click":
        case "menu.choose": {
          const { x, y } = Schema.decodeUnknownSync(Point)(await page.locate(step))
          if (step.op === "menu.choose") await ui.menu(step.menu, x, y)
          else await ui.display.click(x, y, 1)
          return
        }
        case "keyboard.press":
          await ui.shortcut(step.command, step.keys)
          return
        case "background.terminate":
          await ui.terminate()
          return
        case "background.expectRunning":
          await ui.running()
          return
        case "popup.open":
          await ui.openPopup()
          return
        case "popup.close":
          await ui.closePopup()
          return
        case "popup.click":
        case "popup.expectText": {
          const expression = `(${popupTarget})(${JSON.stringify(step)})`
          let result: unknown
          await observe(step.op, async () => {
            result = await ui.popup(expression)
            return !!result
          })
          if (step.op === "popup.click") {
            await ui.clickPopup(result)
          }
          return
        }
        case "clipboard.expectText":
          await observe(step.op, async () => {
            const actual = await ui.display.clipboard()
            return step.contains ? actual.includes(step.text) : actual === step.text
          })
          return
        case "storage.expect":
        case "storage.expectFields":
          await observe(step.op, async () => matchesStorage(step, await ui.readStorage(step.key)))
          return
      }
    },
  }
}
