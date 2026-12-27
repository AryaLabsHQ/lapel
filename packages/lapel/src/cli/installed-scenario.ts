import { existsSync } from "node:fs"
import { networkInterfaces } from "node:os"
import type { TargetName } from "../target.ts"
import type { BrowserStep, Installation } from "../testing/protocol.ts"
import { interact } from "./browser-chrome.ts"
import type { ScenarioDriver, StepObservation } from "./browser-driver.ts"
import { launchBrowser } from "./dev/browser.ts"
import { expectAction } from "./installed-action.ts"
import { type InstalledPackage, installedPackage } from "./installed-package.ts"
import { installedPage } from "./installed-page.ts"
import { installationResources } from "./installed-proof.ts"
import * as Observation from "./observations.ts"
import { Diagnostic, installationIssue, type TestRef } from "./protocol.ts"
import type { Catalog } from "./report.ts"
import { storageCheckpoints } from "./storage-checkpoints.ts"
import { openToolbar } from "./test-chrome.ts"

// Request interception cannot isolate an extension worker, WebSocket or
// browser API. Require an externally isolated network namespace as well.
export function requireOffline(target: TargetName) {
  const interfaces = Object.keys(networkInterfaces())
  if (
    target !== "chrome" ||
    process.platform !== "linux" ||
    !existsSync("/.dockerenv") ||
    interfaces.length !== 1 ||
    interfaces[0] !== "lo"
  )
    throw new Diagnostic(installationIssue("LAPEL_INSTALLATION_OFFLINE"))
}

export async function installedScenario(
  unpacked: string,
  test: TestRef,
  installation: Installation,
  nodes: typeof Catalog.Type.nodes,
  version: string,
): Promise<ScenarioDriver> {
  requireOffline("chrome")
  const resources = installationResources(nodes)
  const cleanup = new AsyncDisposableStack()
  const context = await launchBrowser(true).catch(() => {
    throw new Diagnostic(installationIssue("LAPEL_INSTALLATION_SETUP"))
  })
  let active: InstalledPackage | undefined
  cleanup.defer(async () => active?.[Symbol.asyncDispose]())
  // This case owns the whole profile. Shut the browser down before removing
  // its package. A busy renderer cannot acknowledge per-page CDP cleanup.
  cleanup.defer(() => context.close())
  try {
    if (context.browser()?.version() !== version)
      throw new Error("Installed scenario browser changed")
    context.setDefaultTimeout(5000)
    await context.route(/^https?:/, (route) => route.abort())
    const pkg = await installedPackage(context, unpacked, installation)
    active = pkg
    const storage = test.uses?.includes("storage")
      ? await storageCheckpoints(context, pkg.id)
      : undefined
    let page: Awaited<ReturnType<typeof installedPage>> | undefined
    let popup: Awaited<ReturnType<typeof openToolbar>> | undefined
    let panel: string | undefined
    let started = !pkg.previous
    let cold: "stopped" | "triggered" | undefined
    page = await installedPage(context, pkg, installation)

    function authorize(key: string, caller?: string) {
      const action = resources.get(key)
      if (
        pkg.previous ||
        !caller ||
        action?.type !== "Chrome.WorkerAction" ||
        !action.from?.includes(caller)
      )
        throw new Error("Unexpected installed action caller")
    }

    async function execute(step: BrowserStep): Promise<StepObservation> {
      if (!page || (!started && step.op !== "extension.installPrevious"))
        throw new Error("Expected an installed extension")
      if (cold === "stopped") {
        if (step.op !== "page.open" && step.op !== "page.navigate" && step.op !== "popup.open")
          throw new Error("Expected a cold worker trigger")
        cold = "triggered"
      } else if (
        cold === "triggered" &&
        step.op !== "background.expectRunning" &&
        step.op !== "page.expectScript"
      )
        throw new Error("Confirm the cold worker before issuing a second trigger")
      switch (step.op) {
        case "extension.installPrevious":
          if (started || !pkg.previous) throw new Error("Unexpected previous extension")
          started = true
          return Observation.cdp
        case "extension.upgrade": {
          if (popup || !pkg.previous) throw new Error("Unexpected upgrade")
          const retired = page
          page = undefined
          await retired[Symbol.asyncDispose]()
          await storage?.beforeUpgrade()
          await pkg.upgrade()
          await storage?.afterUpgrade()
          page = await installedPage(context, pkg, installation)
          return Observation.cdp
        }
        case "extension.expectSameId":
          await pkg.expectSameId()
          return Observation.cdp
        case "background.terminate":
          if (popup) throw new Error("Close the popup before termination")
          await pkg.terminate()
          cold = "stopped"
          return Observation.cdp
        case "background.expectRunning":
          await pkg.expectRunning()
          cold = undefined
          return Observation.cdp
        case "popup.open": {
          if (popup || resources.get(step.popup)?.type !== "Browser.Popup")
            throw new Error("Expected the registered popup")
          const tab = page.active()
          await pkg.beforeTrigger()
          popup = await openToolbar(tab, pkg.id)
          panel = step.popup
          return Observation.cdp
        }
        case "popup.click":
        case "popup.expectText":
          if (step.op === "popup.click") await storage?.baseline()
          if (
            !popup ||
            (await popup.evaluate(`(${interact})(${JSON.stringify(step)},false)`)) !== true
          )
            throw new Error("Popup interaction failed")
          return step.op === "popup.click" ? Observation.fixture : Observation.cdp
        case "popup.expectAction": {
          const target = popup
          if (!target) throw new Error("Popup unavailable")
          authorize(step.action, panel)
          await expectAction(step, (request) =>
            target.evaluate(
              `chrome.runtime.sendMessage(JSON.parse(${JSON.stringify(JSON.stringify(request))}))`,
            ),
          )
          return Observation.cdp
        }
        case "popup.close":
          if (!popup) throw new Error("Popup unavailable")
          await popup[Symbol.asyncDispose]()
          popup = undefined
          panel = undefined
          return Observation.cdp
        case "storage.seed":
        case "storage.checkpoint":
        case "storage.expectRaw":
        case "storage.expectUnchanged":
        case "storage.expect":
        case "storage.expectFields": {
          if (!storage) throw new Error("Storage unavailable")
          if (
            (step.op === "storage.expect" || step.op === "storage.expectFields") &&
            resources.get(`Storage/${step.key}`)?.type !== "Browser.Storage"
          )
            throw new Error("Unknown storage record")
          const changed = await storage.step(step)
          if (step.op === "storage.seed" || step.op === "storage.checkpoint")
            return Observation.fixture
          return step.op === "storage.expectUnchanged"
            ? Observation.playwright
            : { ...Observation.playwright, changed }
        }
        case "clipboard.expectText":
        case "keyboard.press":
        case "menu.choose":
          throw new Error("Native input is unavailable")
        default:
          if (popup) throw new Error("Close the popup before using the document")
          if (step.op === "page.open" || step.op === "page.navigate") await storage?.baseline()
          if (step.op === "page.expectScript" || step.op === "page.expectAction") {
            if (!resources.get(step.script)?.automatic)
              throw new Error("Expected an automatic script")
            if (step.op === "page.expectAction") authorize(step.action, step.script)
          }
          return page.step(step)
      }
    }
    return {
      async step(step) {
        page?.check()
        const result = await execute(step)
        page?.check()
        return result
      },
      [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
    }
  } catch (error) {
    await cleanup.disposeAsync()
    if (error instanceof Diagnostic) throw error
    throw new Diagnostic(installationIssue("LAPEL_INSTALLATION_SETUP"))
  }
}
