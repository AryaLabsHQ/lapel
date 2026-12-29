import * as BrowserTest from "@lapeljs/core/browser/testing"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { resolve } from "../../src/binding.ts"
import popup from "./new-tab-popup.ts"
import page from "./new-tab-page.ts"
import { NewTab, Visits } from "./new-tab-resources.ts"
import { Page } from "./resources.ts"

const bindings = [BrowserTest.storageCollection(Visits)]
BrowserTest.newTab(page, { bindings })
BrowserTest.popup(popup, { bindings })
// @ts-expect-error A new tab is not a toolbar popup.
BrowserTest.popup(page, { bindings })
// @ts-expect-error A popup is not a new tab.
BrowserTest.newTab(popup, { bindings })
resolve({ read: Visits.read, copy: Chrome.Clipboard.write }, "newtab")
// @ts-expect-error Only a popup has an active tab to call into.
resolve({ read: Page.Read }, "newtab")
// @ts-expect-error A new tab cannot be closed like a popup.
resolve({ close: Chrome.closePopup }, "newtab")
// @ts-expect-error A new tab has no mount escape hatch.
NewTab.mount(() => Effect.void)
