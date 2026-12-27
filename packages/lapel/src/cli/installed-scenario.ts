import { existsSync } from "node:fs"
import { networkInterfaces } from "node:os"
import type { TargetName } from "../target.ts"
import type { BrowserStep, Installation } from "../testing/protocol.ts"
import { interact } from "./browser-chrome.ts"
import type { ScenarioDriver, StepObservation } from "./browser-driver.ts"
import { chromeControl } from "./chrome-controls.ts"
import { controlFailure } from "./control-failure.ts"
import { launchBrowser } from "./dev/browser.ts"
import { fixtureNetwork } from "./fixture-network.ts"
import { expectAction } from "./installed-action.ts"
import { type InstalledPackage, installedPackage } from "./installed-package.ts"
import { installedPage } from "./installed-page.ts"
import { installationResources, validCommand } from "./installed-proof.ts"
import { isInput } from "./journey.ts"
import * as Observation from "./observations.ts"
import { overlayControl } from "./overlay-controls.ts"
import { waitForPaint } from "./overlay-controls-scope.ts"
import { Diagnostic, installationIssue, type TestRef } from "./protocol.ts"
import type { Catalog } from "./report.ts"
import { storageCheckpoints } from "./storage-checkpoints.ts"
import { openToolbar } from "./test-chrome.ts"
import { captureVisual, type VisualBudget } from "./visual.ts"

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
  visuals: VisualBudget,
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
    const network = await fixtureNetwork(context, installation, () => active?.id)
    cleanup.defer(() => network.close())
    const pkg = await installedPackage(context, unpacked, installation)
    active = pkg
    const storage = test.uses?.includes("storage")
      ? await storageCheckpoints(context, pkg.id)
      : undefined
    let page: Awaited<ReturnType<typeof installedPage>> | undefined
    let popup: Awaited<ReturnType<typeof openToolbar>> | undefined
    let panel: string | undefined
    let preview = false
    const scripts = new Set<string>()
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

    async function interactWithControl(
      step: Extract<BrowserStep, { op: "popup.control" | "page.control" }>,
    ): Promise<StepObservation> {
      const { control } = step
      if ("command" in control && control.command) {
        if (
          preview ||
          pkg.previous ||
          (step.op === "page.control" && !step.host) ||
          !validCommand(
            resources,
            test,
            control.command,
            step.op === "popup.control" ? { panel } : { scripts },
          )
        )
          throw new Error("Unexpected control owner")
      }
      if (isInput(control.kind)) await storage?.baseline()
      let png: Uint8Array | undefined
      if (step.op === "popup.control") {
        if (!popup) throw new Error("Popup unavailable")
        if ((control.kind === "preview" && preview) || (control.kind === "endPreview" && !preview))
          throw new Error("Unexpected preview transition")
        const target = popup
        try {
          if (control.kind === "screenshot" || control.kind === "expectScreenshot")
            await waitForPaint(target)
          png = await chromeControl(target, step.control)
        } catch (error) {
          throw await controlFailure(step, error, target, visuals)
        }
        if (control.kind === "preview" || control.kind === "endPreview")
          preview = control.kind === "preview"
      } else {
        if (!page || popup) throw new Error("Expected an active document")
        const target = page.active()
        try {
          png = await overlayControl(target, step.control, step.host)
        } catch (error) {
          throw await controlFailure(step, error, target, visuals)
        }
      }
      if (control.kind !== "screenshot" && control.kind !== "expectScreenshot")
        return Observation.cdp
      if (!png) throw new Error("Missing screenshot")
      const source = step.op === "page.control" ? Observation.playwright : Observation.cdp
      return { ...source, visual: await captureVisual(control, png, visuals) }
    }

    async function execute(step: BrowserStep): Promise<StepObservation> {
      if (!page || (!started && step.op !== "extension.installPrevious"))
        throw new Error("Expected an installed extension")
      if (cold === "stopped") {
        // Opening a second tab first could wake the worker before the intended trigger.
        if (step.op === "page.open" && step.decoy)
          throw new Error("Open the decoy before termination")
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
        case "fixture.expectPending":
        case "fixture.service":
          return network.step(step)
        case "page.control":
        case "popup.control":
          return interactWithControl(step)
        case "extension.installPrevious":
          if (started || !pkg.previous) throw new Error("Unexpected previous extension")
          started = true
          return Observation.cdp
        case "extension.upgrade": {
          if (popup || !pkg.previous) throw new Error("Unexpected upgrade")
          const retired = page
          page = undefined
          await retired[Symbol.asyncDispose]()
          scripts.clear()
          await storage?.beforeUpgrade()
          await network.retire()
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
          await network.retire()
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
          if (preview) throw new Error("Expected the actual toolbar")
          if (step.op === "popup.click") await storage?.baseline()
          if (
            !popup ||
            (await popup.evaluate(`(${interact})(${JSON.stringify(step)},false)`)) !== true
          )
            throw new Error("Popup interaction failed")
          return step.op === "popup.click" ? Observation.fixture : Observation.cdp
        case "popup.expectAction": {
          const target = popup
          if (!target || preview) throw new Error("Popup unavailable")
          authorize(step.action, panel)
          await expectAction(step, (request) =>
            target.evaluate(
              `chrome.runtime.sendMessage(JSON.parse(${JSON.stringify(JSON.stringify(request))}))`,
            ),
          )
          return Observation.cdp
        }
        case "popup.close":
          if (!popup || preview) throw new Error("Expected the actual toolbar")
          await popup[Symbol.asyncDispose]()
          popup = undefined
          panel = undefined
          return Observation.cdp
        case "storage.seed":
        case "storage.checkpoint":
        case "storage.expectAll":
        case "storage.expectAbsent":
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
        default: {
          if (popup && step.op !== "page.fetch" && step.op !== "page.expectActive")
            throw new Error("Close the popup before using the document")
          if (step.op === "page.open" || step.op === "page.navigate") {
            scripts.clear()
            await storage?.baseline()
          }
          if (step.op === "page.expectScript" || step.op === "page.expectAction") {
            if (!resources.get(step.script)?.automatic)
              throw new Error("Expected an automatic script")
            if (step.op === "page.expectAction") authorize(step.action, step.script)
          }
          const result = await page.step(step)
          if (step.op === "page.expectScript") scripts.add(step.script)
          return result
        }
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
