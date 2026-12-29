import { Schema } from "effect"
import type { StorageArea } from "../../chrome/storage-area.ts"
import { type BrowserStep, chromeOnly, matchesArea, Refused } from "../../testing/protocol.ts"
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
  // about:addons runs in the browser's own process, so its view can be read directly.
  const shortcuts = `[...gBrowser.tabs].filter(({ linkedBrowser: tab }) =>
    tab.currentURI.spec === "about:addons" &&
    tab.contentWindow?.gViewController?.currentViewId?.startsWith("addons://shortcuts/"))`
  const selected = (page: Page) =>
    `(ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs")
      .NavigableManager.getIdForBrowser(gBrowser.selectedBrowser) === ${JSON.stringify(page.context)})`
  // Runs in one task of Firefox's own process, so the state it finds cannot change under it.
  const ready = (page: Page, surface: "page" | "menu" | "popup") => `(()=>{
        if (!${selected(page)})
          throw new Error("Firefox fixture is not in the foreground")
        if (Services.focus.activeWindow !== window) return false
        const allowed = ${surface === "popup" ? "panel" : surface === "menu" ? "menu" : "null"}
        if (${surface !== "page"} && (allowed?.state !== "open" || allowed.ownerDocument !== document)) return false
        return ![...document.querySelectorAll("panel, menupopup")].some(el =>
          (el.state === "open" || el.state === "showing") && !allowed?.contains(el))
      })()`
  // A popup can render the page target before closing itself. Wait only
  // for the same tab to regain focus. Neither focus nor input is replayed.
  async function foreground(page: Page, surface: "page" | "menu" | "popup") {
    const check = async () => {
      const focused = surface !== "page" || (await page.focused())
      if (surface !== "page") await page.verify()
      return focused && (await ui(ready(page, surface))) === true
    }
    if (surface !== "popup") return observe(`${surface} foreground`, check)
    if (!(await check())) throw new Error("Unexpected Firefox foreground target")
  }
  /** Hide the popup if it is still open and the allowed expression holds. */
  async function dismissPopup(allowed = "true") {
    const closed = await ui(`(()=>{
      if (!panel) return false
      if (!${allowed}) throw new Error("Unexpected Firefox foreground target")
      panel.hidePopup()
      return true
    })()`)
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
    dismissPopup: () => dismissPopup(),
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
    // As in Chrome, closing succeeds after the popup has closed itself. Firefox also
    // keeps a popup open behind a tab that its click opened, such as shortcut settings.
    // The popup may close itself at any moment, so check and hide it in one task.
    async closePopup() {
      if (!popupPage) throw new Error("No Firefox action popup")
      await dismissPopup(`(!${selected(popupPage)} || ${ready(popupPage, "popup")})`)
      popupPage = undefined
    },
    shortcutsOpen: async () => (await ui(`${shortcuts}.length > 0`)) === true,
    async closeShortcuts() {
      await ui(`${shortcuts}.forEach((tab) => gBrowser.removeTab(tab))`)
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
      const acknowledged = await ui(`(()=>{
        const {session}=ChromeUtils.importESModule("chrome://remote/content/components/RemoteAgent.sys.mjs").RemoteAgent.webDriverBiDi
        const actor=popup.browsingContext.currentWindowGlobal.getActor("MarionetteCommands")
        return actor.clickElement(${JSON.stringify(target)},session.capabilities).then(
          () => true,
          (error) => {
            if (error.name !== "AbortError") throw error
            return false
          },
        )
      })()`)
      // A popup that closes in its own click handler never acknowledges the click.
      if (acknowledged !== true)
        await observe("Firefox popup close", async () => !(await hasPopup()))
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
  uses: readonly string[] = [],
): Promise<ScenarioDriver> {
  const ui = await controls(firefox, id)
  await ui.closeShortcuts()
  await ui.clearStorage()
  await ui.display.clear()
  let page: Page | undefined
  // What a later check compares with: the state just before the latest input, or
  // before the first popup that opened without one.
  let entered = false
  let stored: Record<StorageArea, Awaited<ReturnType<typeof ui.readArea>>> | undefined
  let clipboard: string | undefined
  let settingsOpen: boolean | undefined
  async function mark(input: boolean) {
    if (entered && !input) return
    entered = input
    clipboard = undefined
    if (uses.includes("storage"))
      stored = { local: await ui.readArea("local"), sync: await ui.readArea("sync") }
    if (input && uses.includes("clipboard")) clipboard = await ui.display.clipboard()
  }
  async function expectClipboard(
    step: Extract<BrowserStep, { op: "clipboard.expectText" }>,
  ): Promise<StepObservation> {
    let actual = ""
    await observe(step.op, async () => {
      actual = await ui.display.clipboard()
      return step.contains ? actual.includes(step.text) : actual === step.text
    })
    return { ...Observation.x11, ...(clipboard !== undefined && { changed: actual !== clipboard }) }
  }
  return {
    async [Symbol.asyncDispose]() {
      try {
        await ui.dismissMenu()
        await ui.dismissPopup()
        await ui.closeShortcuts()
      } finally {
        await page?.[Symbol.asyncDispose]()
      }
    },
    async step(step): Promise<StepObservation> {
      if (step.op.startsWith("newTab.")) throw new Refused("New tab pages require Chrome.")
      if (chromeOnly(step)) throw new Refused("This operation requires Chrome.")
      switch (step.op) {
        case "storage.seed":
          await ui.seedStorage(step.area ?? "local", step.values)
          return Observation.fixture
        case "storage.expect":
        case "storage.expectFields":
        case "storage.expectAll":
        case "storage.expectAbsent":
        case "storage.expectRaw": {
          const area = step.area ?? "local"
          await observe(step.op, async () => matchesArea(step, await ui.readArea(area)))
          return {
            ...Observation.bidi,
            ...(stored && { changed: !matchesArea(step, stored[area]) }),
          }
        }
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
          await mark(false)
          await ui.openPopup(page)
          return Observation.x11
        case "popup.close":
          await ui.closePopup()
          return Observation.bidi
        case "popup.expectShortcutSettings":
          if (settingsOpen === undefined)
            throw new Refused("Name the popup command that opens the shortcut settings.")
          if (settingsOpen) throw new Error("The shortcut settings were already open")
          await observe(step.op, ui.shortcutsOpen)
          return { ...Observation.bidi, changed: true }
        case "popup.click":
        case "popup.expectText": {
          // Tasks that are already due run before Firefox tears a popup down.
          if (step.op === "popup.click" && step.close)
            throw new Refused(
              "Firefox cannot close a popup in the task of its click. Call popup.close() as the next step.",
            )
          const expression = `(${popupTarget})(${JSON.stringify(step)})`
          let result: unknown
          await observe(step.op, async () => {
            result = await ui.popup(expression)
            return !!result
          })
          if (step.op === "popup.click") {
            await mark(true)
            if (step.command !== undefined) settingsOpen = await ui.shortcutsOpen()
            await ui.clickPopup(result)
          }
          return Observation.webdriver
        }
        case "clipboard.expectText":
          return await expectClipboard(step)
        default:
          throw new Error("Unsupported operation on Firefox")
      }
    },
  }
}
