import { Schema } from "effect"
import type { StorageArea } from "../../chrome/storage-area.ts"
import { type BrowserStep, matchesArea, Refused } from "../../testing/protocol.ts"
import type { Menus, ScenarioDriver, StepObservation } from "../browser-driver.ts"
import { shortcutKeys } from "../native-display.ts"
import * as Observation from "../observations.ts"
import type { Firefox } from "./launch.ts"
import { observe, openPage, Point } from "./page.ts"

export { openPage }

type Page = Awaited<ReturnType<typeof openPage>>

const Values = Schema.Record(Schema.String, Schema.Unknown)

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
    const popups = [...extension.views].filter(v => v.viewType === "popup" && v.isTopContext &&
      v.uri.spec === extension.baseURL + "popup.html" &&
      v.browsingContext?.embedderElement?.closest("panel")?.state === "open")
    if (popups.length > 1) throw new Error("Ambiguous Firefox popup")
    const popup = popups[0]
    const panel = popup?.browsingContext.embedderElement.closest("panel")
    const menu = document.getElementById("contentAreaContextMenu")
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
  const sync = (expression: string) =>
    ui(`(async()=>{
    if (!extension.hasPermission("storage")) return null
    const {extensionStorageSync:store} = ChromeUtils.importESModule("resource://gre/modules/ExtensionStorageSync.sys.mjs")
    return (${expression})
  })()`)
  // A popup can render the page target before closing itself. Wait only
  // for the same tab to regain focus. Neither focus nor input is replayed.
  async function foreground(page: Page, surface: "page" | "menu" | "popup") {
    const check = async () => {
      const focused = surface !== "page" || (await page.focused())
      if (surface !== "page") await page.verify()
      const ready = await ui(`(()=>{
        const { NavigableManager } = ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs")
        if (NavigableManager.getIdForBrowser(gBrowser.selectedBrowser) !== ${JSON.stringify(page.context)})
          throw new Error("Firefox fixture is not in the foreground")
        if (Services.focus.activeWindow !== window) return false
        const allowed = ${surface === "popup" ? "panel" : surface === "menu" ? "menu" : "null"}
        if (${surface !== "page"} && (allowed?.state !== "open" || allowed.ownerDocument !== document)) return false
        return ![...document.querySelectorAll("panel, menupopup")].some(el =>
          (el.state === "open" || el.state === "showing") && !allowed?.contains(el))
      })()`)
      return focused && ready === true
    }
    if (surface !== "popup") return observe(`${surface} foreground`, check)
    if (!(await check())) throw new Error("Unexpected Firefox foreground target")
  }
  async function dismissPopup(required: boolean) {
    const closed = await ui(`(()=>{
      if (!panel) return false
      panel.hidePopup()
      return true
    })()`)
    if (required && !closed) throw new Error("No Firefox action popup")
    if (closed) await observe("Firefox popup close", async () => !(await hasPopup()))
  }
  let registered = false
  let popupPage: Page | undefined
  async function requirePopup() {
    if (!popupPage) throw new Error("No Firefox action popup")
    await foreground(popupPage, "popup")
  }
  return {
    waitForPage: (page: Page) => foreground(page, "page"),
    async click(page: Page, x: number, y: number) {
      await foreground(page, "page")
      await display.click(x, y, 1)
    },
    display,
    hasPopup,
    dismissPopup: () => dismissPopup(false),
    async dismissMenu() {
      await ui("menu?.hidePopup()")
    },
    async openPopup(page: Page) {
      await foreground(page, "page")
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
      await foreground(page, "page")
      await display.click(x, y, 1)
      await observe("Firefox action popup", hasPopup)
      popupPage = page
    },
    // As in Chrome, closing succeeds after the popup has closed itself.
    async closePopup() {
      if (!popupPage) throw new Error("No Firefox action popup")
      if (await hasPopup()) {
        await requirePopup()
        await dismissPopup(false)
      }
      popupPage = undefined
    },
    async popup(expression: string) {
      await requirePopup()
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
      await requirePopup()
      // Let WebDriver click the exact live element. On X11 Firefox grabs the
      // pointer for panels, so a screen click can dismiss an open popup.
      await ui(`(()=>{
        const {session}=ChromeUtils.importESModule("chrome://remote/content/components/RemoteAgent.sys.mjs").RemoteAgent.webDriverBiDi
        const actor=popup.browsingContext.currentWindowGlobal.getActor("MarionetteCommands")
        return actor.clickElement(${JSON.stringify(target)},session.capabilities)
      })()`)
    },
    async clearStorage() {
      await storage(`(async()=>{
        const {extensionStorageSession} = ChromeUtils.importESModule("resource://gre/modules/ExtensionStorage.sys.mjs")
        const {extensionStorageSync} = ChromeUtils.importESModule("resource://gre/modules/ExtensionStorageSync.sys.mjs")
        await store.clear()
        extensionStorageSession.clear(extension)
        await extensionStorageSync.clear(extension)
      })()`)
    },
    async readStorage(key: string) {
      const name = JSON.stringify(key)
      return storage(`(await store.get(${name}))[${name}]`)
    },
    /** Everything in one area, read back as JSON. */
    async readArea(area: StorageArea) {
      const values = await (area === "sync"
        ? sync("store.get(extension, null)")
        : storage("store.get(null)"))
      return Schema.decodeUnknownSync(Values)(values)
    },
    /** Write through Firefox's own backend and notify the extension's listeners. */
    async seedStorage(area: StorageArea, values: Schema.JsonObject) {
      // Parse in Firefox's realm, so keys such as "__proto__" stay own properties.
      const items = `JSON.parse(${JSON.stringify(JSON.stringify(values))})`
      const written = await (area === "sync"
        ? sync(`(await store.set(extension, ${items}), true)`)
        : storage(`(async()=>{
            const changes = await store.set(${items})
            if (changes) db.notifyListeners(extension.id, changes)
            return true
          })()`))
      if (written !== true) throw new Error("Firefox extension storage is unavailable")
    },
    async shortcut(page: Page, command: string, keys?: string) {
      const bound = await ui(
        `(await extension.shortcuts.allCommands()).find(c=>c.name===${JSON.stringify(command)})?.shortcut`,
      )
      if (typeof bound !== "string" || !bound) throw new Error("Firefox shortcut unavailable")
      await foreground(page, "page")
      await display.keys(shortcutKeys(command, bound, "firefox", keys))
    },
    async menu(page: Page, menu: string, x: number, y: number) {
      const item = `document.getElementById(${JSON.stringify(`${widget}-menuitem-_${menu}`)})`
      const list = 'document.getElementById("contentAreaContextMenu")'
      const keys = async (...sequence: string[]) => {
        await foreground(page, "menu")
        await display.keys(...sequence)
      }
      await foreground(page, "page")
      await display.click(x, y, 3)
      await observe(
        "Firefox menu item",
        async () => (await ui(`${list}.state === "open" && ${list}.contains(${item})`)) === true,
      )
      // Firefox appends extension items last. In a selected frame both frame
      // and selection entries can apply, so Firefox puts them in a submenu.
      await keys("End")
      await observe(
        "Firefox extension menu",
        async () =>
          (await ui(`${list}.querySelector('[_moz-menuactive="true"]')?.contains(${item})`)) ===
          true,
      )
      if (await ui(`${item}.parentElement !== ${list}`)) {
        await keys("Right")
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
        await keys("Home", ...Array<string>(index).fill("Down"))
      }
      await observe(
        "Firefox menu selection",
        async () =>
          (await ui(
            `${item}.matches('[_moz-menuactive="true"]') && ${item}.checkVisibility() && !${item}.disabled`,
          )) === true,
      )
      await keys("Return")
      await observe(
        "Firefox menu dismissal",
        async () => (await ui(`${list}.state==="closed"`)) === true,
      )
    },
    async terminate() {
      await observe(
        "event page ready",
        async () =>
          (await ui('["running","stopped"].includes(extension.backgroundState)')) === true,
      )
      await ui('extension.backgroundState === "running" && extension.terminateBackground()')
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
  const matches = document.querySelectorAll(step.selector)
  // Text is read from the first match, as in Chrome. A click needs one target.
  if (step.op === "popup.click" && matches.length > 1)
    throw new Error("Ambiguous Firefox popup selector")
  const el = matches[0]
  if (document.readyState !== "complete" || !(el instanceof HTMLElement) || !el.checkVisibility())
    return false
  if (step.op === "popup.expectText")
    return step.contains ? el.textContent?.includes(step.text) : el.textContent === step.text
  if (el.matches(':disabled, [aria-disabled="true"]')) return false
  return el
}

export async function scenario(
  firefox: Firefox,
  id: string,
  menus: Menus,
): Promise<ScenarioDriver> {
  const ui = await controls(firefox, id)
  await ui.clearStorage()
  await ui.display.clear()
  let page: Page | undefined
  return {
    async [Symbol.asyncDispose]() {
      try {
        await ui.dismissMenu()
        await ui.dismissPopup()
      } finally {
        await page?.[Symbol.asyncDispose]()
      }
    },
    async step(step): Promise<StepObservation> {
      if (step.op.startsWith("newTab.")) throw new Refused("New tab pages require Chrome.")
      switch (step.op) {
        case "storage.seed":
          await ui.seedStorage(step.area ?? "local", step.values)
          return Observation.fixture
        case "storage.expect":
        case "storage.expectFields":
        case "storage.expectAll":
        case "storage.expectAbsent":
        case "storage.expectRaw":
          await observe(step.op, async () =>
            matchesArea(step, await ui.readArea(step.area ?? "local")),
          )
          return Observation.bidi
      }
      if (step.op === "page.open") {
        if (page) throw new Error("Fixture already open")
        page = await openPage(firefox, step.html)
        return Observation.fixture
      }
      if (!page) throw new Refused("Open a fixture page with page.open first.")
      await page.verify()
      switch (step.op) {
        case "page.navigate":
          await page.navigate(step.html)
          return Observation.fixture
        case "page.selectText":
          await ui.waitForPage(page)
          await page.locate(step)
          return Observation.fixture
        case "page.expectAttached":
        case "page.expectAbsent":
          return { ...Observation.bidi, probe: await page.probe(step) }
        case "page.click":
        case "menu.choose": {
          if (
            step.op === "menu.choose" &&
            !menus.some((menu) => menu.name === step.menu && menu.contexts.includes(step.kind))
          )
            throw new Error("Firefox menu unavailable for this context")
          await ui.waitForPage(page)
          const { x, y } = Schema.decodeUnknownSync(Point)(await page.locate(step))
          if (step.op === "menu.choose") await ui.menu(page, step.menu, x, y)
          else await ui.click(page, x, y)
          return Observation.x11
        }
        case "keyboard.press":
          await ui.shortcut(page, step.command, step.keys)
          return Observation.x11
        case "background.terminate":
          await ui.terminate()
          return Observation.bidi
        case "background.expectRunning":
          await ui.running()
          return Observation.bidi
        case "popup.open":
          await ui.openPopup(page)
          return Observation.x11
        case "popup.close":
          await ui.closePopup()
          return Observation.bidi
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
          return Observation.webdriver
        }
        case "clipboard.expectText":
          await observe(step.op, async () => {
            const actual = await ui.display.clipboard()
            return step.contains ? actual.includes(step.text) : actual === step.text
          })
          return Observation.x11
        default:
          throw new Error("Unsupported operation on Firefox")
      }
    },
  }
}
