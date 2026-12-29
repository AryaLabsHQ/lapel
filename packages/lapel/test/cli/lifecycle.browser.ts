import assert from "node:assert/strict"
import { mkdtempDisposableSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { group, keptTasks, lostTasks } from "./lifecycle-project.ts"

// Profiles of this run only, so that another run cannot look like a leak.
using temporary = mkdtempDisposableSync(join(tmpdir(), "lapel-lifecycle-"))
process.env.TMPDIR = temporary.path

interface Surface {
  readonly name: string
  readonly target: string
  readonly start: string
  readonly open: string
  readonly page: string
  readonly key: string
}

/** What a page saves in the click's own task or as it closes is kept. Later work is lost. */
async function closing({ name, target, start, open, page, key }: Surface) {
  const scenario = (id: string, body: string) => `
      scenario("${id}", ${target}, { page: pages, popup: popups, newTab: tabs, storage: Storage }, function* ({ page, popup, newTab, storage }) {
        ${start}
        ${body}
      })`
  const close = (id: string) => `
        ${open}
        yield* ${page}.click("#${id}", { close: true })`
  const saved = (id: string) =>
    id.endsWith("mirror")
      ? `
        ${open}
        yield* ${page}.expectText("#kept", "${id}")
        yield* ${page}.close()`
      : `
        yield* storage.expectRaw("${key}", [], "${id}")`
  await group(
    name,
    [
      scenario("kept", keptTasks.map((id) => close(id) + saved(id)).join("")),
      ...lostTasks.map((id) =>
        scenario(
          id,
          `${close(id)}
        yield* Effect.sleep(200)
        yield* storage.expectAll({})
        ${open}
        yield* ${page}.expectText("#kept", "nothing")
        // The same work is saved when the page stays open.
        yield* ${page}.click("#${id}")
        yield* Effect.sleep(200)
        yield* ${page}.close()${saved(id)}`,
        ),
      ),
    ].join(","),
    Object.fromEntries(["kept", ...lostTasks].map((id) => [id, "passed"])),
    "worker",
  )
}

// Every group has its own extension folder, browser and profile, so they run side by side.
const only = process.argv[2]
const groups: Record<string, () => Promise<void>> = {
  async editing() {
    await group(
      "editing",
      `
      scenario("chords", Tab, { newTab: tabs, storage: Storage }, function* ({ newTab, storage }) {
        yield* storage.seed({ note: "abc" })
        const tab = yield* newTab.open(Tab)
        yield* tab.expectAttached("body[data-ready]")
        // The editor resets its selection after focus. A key sent too early would be undone.
        yield* tab.locator("#editor").press("End")
        yield* tab.press("!")
        yield* tab.byRole("textbox", "Note").expectText("abc!")
        yield* tab.expectText("#keys", "true")
        yield* tab.press("Mod+a")
        yield* tab.byRole("textbox", "Note").type("Ünder 2")
        yield* tab.locator("#editor").expectText("Ünder 2")
        yield* tab.locator("#editor").fill("filled")
        yield* tab.locator("#editor").expectText("filled")
        yield* storage.expectRaw("note", [], "filled")
      }),
      scenario("close", Tab, { newTab: tabs, storage: Storage }, function* ({ newTab, storage }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.expectAttached("body[data-ready]")
        yield* tab.locator("#editor").type("draft")
        yield* tab.close()
        yield* storage.expectAbsent("note")
        const next = yield* newTab.open(Tab)
        yield* next.expectText("#editor", "draft")
        yield* next.locator("#editor").press("x")
        yield* next.leave()
        yield* storage.expectAbsent("note")
        const last = yield* newTab.open(Tab)
        yield* last.expectText("#editor", "draft", { contains: true })
        yield* last.locator("#editor").press("y")
        yield* last.reload()
        yield* storage.expectAbsent("note")
      })`,
      { chords: "passed", close: "passed" },
    )
  },

  async tabs() {
    const unanswered = {
      operation: "newTab.dialog",
      reason: "No dialog used the earlier answer.",
    }
    const steps = await group(
      "tabs",
      `
      scenario("dialogs", Tab, { newTab: tabs }, function* ({ newTab }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.answerDialog("Ada")
        yield* tab.button("Name").click()
        yield* tab.expectText("#answer", "Ada")
        yield* tab.answerDialog("ignored text")
        yield* tab.button("Sure").click()
        yield* tab.expectText("#answer", "true")
        yield* tab.answerDialog(false)
        yield* tab.button("Name").click()
        yield* tab.expectText("#answer", "null")
        // An alert is dismissed without using the answer.
        yield* tab.answerDialog("later")
        yield* tab.button("Say").click()
        yield* tab.expectText("#answer", "said")
        yield* tab.button("Name").click()
        yield* tab.expectText("#answer", "later")
        yield* tab.button("Sure").click()
        yield* tab.expectText("#answer", "false")
      }),
      scenario("unanswered", Tab, { newTab: tabs }, function* ({ newTab }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.answerDialog("Ada")
        yield* tab.close()
      }),
      scenario("forgotten", Tab, { newTab: tabs }, function* ({ newTab }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.answerDialog("Ada")
        yield* tab.expectText("#theme", "light")
      }),
      scenario("media", Tab, { newTab: tabs }, function* ({ newTab }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.media({ colorScheme: "dark", reducedMotion: "reduce" })
        yield* tab.expectText("#scheme", "dark reduced")
        yield* tab.reload()
        yield* tab.expectText("#scheme", "dark reduced")
        yield* tab.media({ colorScheme: "light", reducedMotion: "no-preference" })
        yield* tab.expectText("#scheme", "light full")
        yield* tab.byRole("link", "Help").expectUrl("https://example.test/help")
        yield* tab.button("Dark").expectBox({ insideViewport: true })
      }),
      scenario("checks", Tab, { newTab: tabs, storage: Storage }, function* ({ newTab, storage }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.click("#dark")
        yield* storage.expectRaw("theme", [], "dark")
        yield* tab.byRole("link", "Help").expectVisible()
        yield* storage.expectRaw("theme", [], "dark")
      }),
      scenario("recovery-full", Tab, { newTab: tabs }, function* ({ newTab }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.fillRecovery()
        yield* tab.locator("#editor").type("no room")
        yield* tab.byRole("alert", "Not saved: ", { contains: true }).expectVisible()
      }),
      // The case before this one left a full localStorage and a page that writes as it closes.
      scenario("clean", Tab, { newTab: tabs, storage: Storage }, function* ({ newTab, storage }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.expectText("#label", "tab 1")
        yield* storage.expectAll({})
      }),
      scenario("same-task", Tab, { newTab: tabs, storage: Storage }, function* ({ newTab, storage }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.button("Dark").click({ close: true })
        yield* storage.expectRaw("theme", [], "dark")
        const late = yield* newTab.open(Tab)
        yield* late.expectText("#theme", "dark")
        yield* late.click("#late", { close: true })
        const wide = yield* newTab.open(Tab)
        yield* wide.byRole("checkbox", "Wide").click({ close: true })
        yield* storage.expectAll({ theme: "dark", wide: true })
      })`,
      {
        dialogs: "passed",
        unanswered,
        forgotten: unanswered,
        media: "passed",
        checks: "passed",
        "recovery-full": "passed",
        clean: "passed",
        "same-task": "passed",
      },
      "worker",
    )
    // Looking at the page is no input, so the stored value is still new since the click.
    assert.partialDeepStrictEqual(steps.checks?.at(-1), { changed: true })
  },

  async faults() {
    const steps = await group(
      "faults",
      `
      scenario("refused", Tab, { newTab: tabs, storage: Storage }, function* ({ newTab, storage }) {
        const tab = yield* newTab.open(Tab)
        const other = yield* newTab.open(Tab)
        const fault = yield* tab.refuseWrites({ limit: "Space" })
        yield* tab.locator("#editor").type("lost")
        yield* fault.expectInjected()
        const text = "Not saved: Resource::kQuotaBytes quota exceeded"
        yield* tab.byRole("alert", text).expectVisible()
        yield* storage.expectAbsent("note")
        // Only this page's writes fail, and only in this area.
        yield* tab.click("#dark")
        yield* storage.expectAll({ theme: "dark" }, { area: "sync" })
        yield* other.click("#dark")
        yield* storage.expectRaw("theme", [], "dark")
        yield* tab.reload()
        yield* tab.locator("#editor").type("again")
        yield* tab.byRole("alert", text).expectVisible()
        yield* fault.recover()
        yield* tab.locator("#editor").type("kept")
        yield* storage.expectRaw("note", [], "againkeptlost")
      }),
      scenario("sync", Tab, { newTab: tabs, storage: Storage }, function* ({ newTab, storage }) {
        const tab = yield* newTab.open(Tab)
        yield* Effect.scoped(Effect.gen(function* () {
          const fault = yield* tab.refuseWrites({ area: "sync", limit: "WriteRate" })
          yield* tab.click("#dark")
          yield* fault.expectInjected()
          yield* tab.byRole("alert", "MAX_WRITE_OPERATIONS_PER_MINUTE", { contains: true }).expectVisible()
        }))
        yield* storage.expectAbsent("theme", { area: "sync" })
        yield* tab.click("#dark")
        yield* storage.expectAll({ theme: "dark" }, { area: "sync" })
      }),
      scenario("reload", Tab, { newTab: tabs }, function* ({ newTab }) {
        const tab = yield* newTab.open(Tab)
        const fault = yield* tab.refuseWrites()
        yield* tab.reload()
        yield* tab.click("#dark")
        yield* fault.expectInjected()
        // The count from before a reload is not lost either.
        yield* tab.reload()
        yield* fault.expectInjected()
        yield* tab.close()
      }),
      scenario("unconfirmed", Tab, { newTab: tabs }, function* ({ newTab }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.refuseWrites()
        yield* tab.expectText("#theme", "light")
      }),
      scenario("not-refused", Tab, { newTab: tabs }, function* ({ newTab }) {
        const tab = yield* newTab.open(Tab)
        const fault = yield* tab.refuseWrites()
        yield* fault.expectInjected()
      }),
      scenario("popup", Panel, { page: pages, popup: popups, storage: Storage }, function* ({ page, popup, storage }) {
        yield* page.open({ html: "<p>Fixture</p>" })
        yield* popup.open(Panel)
        const fault = yield* popup.refuseWrites({ limit: "Space" })
        yield* popup.click("#pin")
        yield* fault.expectInjected()
        yield* popup.expectText("#status", "Resource::kQuotaBytes quota exceeded")
        yield* fault.recover()
        yield* popup.click("#pin")
        yield* popup.expectText("#status", "saved")
        const last = yield* popup.refuseWrites()
        yield* popup.click("#stop")
        yield* last.expectInjected()
        yield* popup.close()
        yield* storage.expectRaw("pinned", [], "pin")
      })`,
      {
        refused: "passed",
        sync: "passed",
        reload: "passed",
        unconfirmed: {
          operation: "newTab.fault",
          reason:
            "A fault was never confirmed. After the write or reply it affects, call its expectInjected().",
        },
        "not-refused": "newTab.fault",
        popup: "passed",
      },
    )
    // Leaving the scope sent the recovery itself.
    assert.equal(steps.sync?.filter((step) => step.op === "newTab.fault").length, 3)
  },

  async popup() {
    const fixture = `
        yield* page.open({ html: "<p>Fixture</p>" })
        yield* popup.open(Panel)`
    const saved = ["pin", "stop", "stopnow", "check", "submit"]
    const settings = `function* ({ page, popup }) {
        ${fixture}
        yield* popup.click("#shortcuts", { command: Commands.Shortcuts })
        yield* popup.expectShortcutSettings()
        yield* popup.close()
      }`
    const steps = await group(
      "popup",
      `
      ${saved
        .map(
          (id) => `scenario("keeps-${id}", Panel, uses, function* ({ page, popup, storage }) {
        ${fixture}
        yield* popup.click("#${id}", { close: true })
        yield* popup.close()
        yield* storage.expectRaw("pinned", [], "${id}")
        yield* popup.open(Panel)
        yield* popup.expectText("#status", "ready")
      }),`,
        )
        .join("\n")}
      scenario("dodge", Panel, uses, function* ({ page, popup }) {
        ${fixture}
        yield* popup.click("#dodge", { close: true })
      }),
      scenario("throws", Panel, uses, function* ({ page, popup }) {
        ${fixture}
        yield* popup.click("#throws", { close: true })
        yield* page.open({ html: "<p>Fixture</p>" })
      }),
      // A named click is real input on the first match, wherever it is.
      scenario("named", Panel, uses, function* ({ page, popup }) {
        ${fixture}
        yield* popup.click("#gesture", { command: Commands.Shortcuts })
        yield* popup.expectText("#status", "trusted active")
        yield* popup.click("#gesture")
        yield* popup.expectText("#status", "scripted active")
      }, { covers: [Commands.Shortcuts] }),
      scenario("covered", Panel, uses, function* ({ page, popup }) {
        ${fixture}
        yield* popup.click("#under", { command: Commands.Shortcuts })
      }, { covers: [Commands.Shortcuts] }),
      scenario("settings", Panel, uses, ${settings}, { covers: [Commands.Shortcuts] }),
      scenario("settings-again", Panel, uses, ${settings}, { covers: [Commands.Shortcuts] }),
      scenario("settings-unopened", Panel, uses, function* ({ page, popup }) {
        ${fixture}
        yield* popup.click("#idle", { command: Commands.Shortcuts })
        yield* popup.expectShortcutSettings()
      }, { covers: [Commands.Shortcuts] }),
      scenario("settings-already-open", Panel, uses, function* ({ page, popup }) {
        ${fixture}
        yield* popup.click("#shortcuts", { command: Commands.Shortcuts })
        yield* popup.expectShortcutSettings()
        yield* popup.close()
        yield* popup.open(Panel)
        yield* popup.click("#idle", { command: Commands.Shortcuts })
        yield* popup.expectShortcutSettings()
      }, { covers: [Commands.Shortcuts] }),
      // The failed case before this one left the settings open.
      scenario("after-settings", Panel, uses, function* ({ page, popup }) {
        ${fixture}
        yield* popup.expectText("#status", "ready")
      }),
      scenario("page-while-open", Panel, uses, function* ({ page, popup, storage }) {
        const doc = yield* page.open({ html: "<p>Fixture</p>" })
        yield* doc.expectAttached("lapel-seen")
        yield* popup.open(Panel)
        yield* doc.expectAbsent("lapel-seen[pinned]")
        yield* doc.expectText("p", "Fixture")
        yield* popup.click("#pin")
        yield* doc.expectAttached("lapel-seen[pinned=pin]")
        yield* popup.expectText("#status", "saved")
        yield* popup.click("#self")
        yield* doc.expectAttached("lapel-seen[pinned=self]")
        yield* popup.close()
      })`.replace(/\buses\b/g, "{ page: pages, popup: popups, storage: Storage }"),
      {
        ...Object.fromEntries(saved.map((id) => [`keeps-${id}`, "passed"])),
        dodge: { operation: "popup.click", reason: "The page did not close after the click." },
        throws: "popup.click",
        named: "passed",
        covered: "popup.click",
        settings: "passed",
        "settings-again": "passed",
        "settings-unopened": "popup.expectShortcutSettings",
        "settings-already-open": "popup.expectShortcutSettings",
        "after-settings": "passed",
        "page-while-open": "passed",
      },
    )
    assert.deepEqual(
      steps["keeps-stop"]?.find((step) => step.op === "popup.click"),
      { op: "popup.click", mode: "browser", mechanism: "cdp", closed: "same-task" },
    )
    assert.partialDeepStrictEqual(
      steps.settings?.find((step) => step.op === "popup.expectShortcutSettings"),
      { mechanism: "cdp", changed: true },
    )
  },

  closingPopup: () =>
    closing({
      name: "closing-popup",
      target: "Panel",
      start: 'yield* page.open({ html: "<p>Fixture</p>" })',
      open: "yield* popup.open(Panel)",
      page: "popup",
      key: "pinned",
    }),

  closingTab: () =>
    closing({
      name: "closing-tab",
      target: "Tab",
      start: "let tab",
      open: "tab = yield* newTab.open(Tab)",
      page: "tab",
      key: "theme",
    }),

  async pages() {
    const steps = await group(
      "pages",
      `
      scenario("documents", Panel, { page: pages, popup: popups }, function* ({ page, popup }) {
        const json = { body: '{"tea":true}', contentType: "application/json" }
        const doc = yield* page.open(json)
        yield* doc.expectText("pre", '{"tea":true}')
        yield* doc.expectText("#shadow", "https: application/json")
        yield* doc.press("Mod+Shift+k")
        yield* doc.expectAttached('lapel-seen[data-key$="Shift+K true" i]')
        yield* doc.reload()
        yield* doc.expectAbsent("lapel-seen[data-key]")
        yield* doc.expectText("pre", "tea", { contains: true })
        const next = yield* page.navigate({ body: "<h1>No</h1>", contentType: "text/html; charset=utf-8", status: 404, secure: false,
          headers: { "content-security-policy": "sandbox; default-src 'none'" } })
        yield* next.expectText("h1", "No")
        yield* next.expectText("#shadow", "http: text/html")
        yield* next.back()
        yield* doc.expectText("#shadow", "https: application/json")
        yield* popup.open(Panel)
        yield* doc.expectText("pre", '{"tea":true}')
        yield* popup.expectText("#status", "ready")
      }),
      scenario("cache-unavailable", Panel, { page: pages, popup: popups }, function* ({ page }) {
        yield* page.open({ html: "<p>One</p>" })
        const next = yield* page.navigate({ html: "<p>Two</p>" })
        yield* next.back({ fromCache: true })
      }),
      scenario("no-earlier-page", Panel, { page: pages, popup: popups }, function* ({ page }) {
        const doc = yield* page.open({ html: "<p>One</p>" })
        yield* doc.back()
      }),
      scenario("wrong-text", Panel, { page: pages, popup: popups }, function* ({ page }) {
        const doc = yield* page.open({ html: "<p>One</p>" })
        yield* doc.expectText("p", "Two")
      })`,
      {
        documents: "passed",
        "cache-unavailable": {
          operation: "page.back",
          reason: "Declare BrowserTest.Browser to keep Chrome's back/forward cache.",
        },
        "no-earlier-page": {
          operation: "page.back",
          reason: "There is no earlier page to go back to.",
        },
        "wrong-text": "page.expectText",
      },
    )
    assert.partialDeepStrictEqual(
      steps.documents?.find((step) => step.op === "page.back"),
      {
        cached: false,
      },
    )
  },

  async restart() {
    const steps = await group(
      "restart",
      `
      scenario("restart", Tab, { newTab: tabs, storage: Storage, browser: Browser }, function* ({ newTab, storage, browser }) {
        yield* storage.expectAll({})
        const tab = yield* newTab.open(Tab)
        yield* tab.locator("#editor").type("draft")
        yield* browser.restart()
        yield* storage.expectAbsent("note")
        const next = yield* newTab.open(Tab)
        yield* next.expectText("#editor", "draft")
        yield* next.click("#dark")
        yield* storage.expectRaw("theme", [], "dark")
        yield* browser.restart()
        yield* storage.expectRaw("theme", [], "dark")
        yield* storage.expectAll({ theme: "dark" }, { area: "sync" })
      }),
      scenario("restore", Tab, { newTab: tabs, storage: Storage, browser: Browser }, function* ({ newTab, storage, browser }) {
        const opened = []
        for (const n of [1, 2, 3]) {
          const tab = yield* newTab.open(Tab)
          yield* tab.expectText("#label", "tab " + n)
          opened.push(tab)
        }
        yield* opened[1].close()
        const [first, third] = yield* browser.restore(Tab)
        yield* first.expectText("#label", "tab 1")
        yield* third.expectText("#label", "tab 3")
        yield* third.locator("#editor").type("still works")
        yield* storage.expectRaw("note", [], "still works")
      }),
      scenario("nothing-to-restore", Tab, { newTab: tabs, browser: Browser }, function* ({ newTab, browser }) {
        const tab = yield* newTab.open(Tab)
        yield* tab.close()
        yield* browser.restore(Tab)
      })`,
      {
        restart: "passed",
        restore: "passed",
        "nothing-to-restore": {
          operation: "browser.restore",
          reason: "Open a new tab before restoring the session.",
        },
      },
      // The macOS temporary folder is behind a link, and Chrome reports where links lead.
      "linked",
    )
    assert.partialDeepStrictEqual(
      steps.restart?.find((step) => step.op === "browser.restart"),
      {
        mode: "browser",
        mechanism: "cdp",
      },
    )
  },

  async unavailable() {
    await group(
      "unavailable",
      `
      scenario("no-extension", Tab, { newTab: tabs, browser: Browser }, function* ({ newTab }) {
        yield* newTab.open(Tab)
      })`,
      { "no-extension": "Chrome did not enable the extension." },
      "empty",
    )
  },

  async cache() {
    const steps = await group(
      "cache",
      `
      scenario("cached", Panel, { page: pages, popup: popups, browser: Browser }, function* ({ page, popup }) {
        const doc = yield* page.open({ body: "[1]", contentType: "application/json" })
        yield* doc.expectAttached("lapel-seen[data-visits='1']")
        const next = yield* page.navigate({ html: "<p>Two</p>" })
        yield* next.back({ fromCache: true })
        yield* doc.expectAttached("lapel-seen[data-visits=restored]")
        yield* popup.open(Panel)
        yield* popup.expectText("#status", "ready")
      }),
      // Chrome keeps only pages that loaded with a successful status.
      scenario("not-cached", Panel, { page: pages, popup: popups, browser: Browser }, function* ({ page }) {
        yield* page.open({ body: "<p>One</p>", contentType: "text/html", status: 404 })
        const next = yield* page.navigate({ html: "<p>Two</p>" })
        yield* next.back({ fromCache: true })
      })`,
      {
        cached: "passed",
        "not-cached": {
          operation: "page.back",
          reason: "Chrome loaded the page again instead of restoring it from its cache.",
        },
      },
    )
    assert.partialDeepStrictEqual(
      steps.cached?.find((step) => step.op === "page.back"),
      {
        cached: true,
      },
    )
  },
}

const chosen = Object.entries(groups).filter(([name]) => !only || name === only)
assert.ok(chosen.length)
const results = await Promise.allSettled(chosen.map(([, run]) => run()))
const failed = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
if (failed.length) throw new AggregateError(failed, "Lifecycle groups failed")
assert.equal(tmpdir(), temporary.path)
assert.deepEqual(
  readdirSync(temporary.path).filter((name) => name.startsWith("lapel-profile-")),
  [],
)
console.log("Lifecycle operations passed")
