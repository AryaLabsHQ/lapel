import { existsSync, readFileSync } from "node:fs"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import { Schema } from "effect"
import type { CDPSession } from "playwright"
import { keyId } from "../chrome/storage-area.ts"
import type { TargetName } from "../target.ts"
import { type BrowserStep, type Installation, Refused } from "../testing/protocol.ts"
import { interactWithPopup } from "./browser-chrome.ts"
import type { ScenarioDriver, StepObservation } from "./browser-driver.ts"
import { observeChromeErrors } from "./browser-errors.ts"
import { chromeControl } from "./chrome-controls.ts"
import { newTabs } from "./chrome-newtab.ts"
import { shortcutSettings } from "./chrome-shortcuts.ts"
import { controlFailure } from "./control-failure.ts"
import { launchBrowser } from "./dev/browser.ts"
import { pageFaults } from "./fixture-fault.ts"
import { fixtureNetwork } from "./fixture-network.ts"
import { type WorkerFixture, workerFixture } from "./fixture-worker.ts"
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

const Manifest = Schema.Struct({
  content_scripts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        js: Schema.optionalKey(Schema.Array(Schema.String)),
        world: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
})

// The catalog can name a script without saying which JavaScript world it shares.
function mainWorldFiles(unpacked: string) {
  const manifest = JSON.parse(readFileSync(join(unpacked, "manifest.json"), "utf8"))
  const { content_scripts = [] } = Schema.decodeUnknownSync(Manifest)(manifest)
  return new Set(content_scripts.flatMap(({ js = [], world }) => (world === "MAIN" ? js : [])))
}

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
  const mainWorld = mainWorldFiles(unpacked)
  const cleanup = new AsyncDisposableStack()
  const cache = !!test.uses?.includes("browser")
  const context = await launchBrowser(true, undefined, { cache }).catch(() => {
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
    const errors = await observeChromeErrors(context)
    let worker: WorkerFixture | undefined
    const clock = !!test.uses?.includes("clock")
    const prepare =
      clock || test.uses?.includes("fault")
        ? (cdp: CDPSession) => {
            worker = workerFixture(cdp, { clock })
            return worker
          }
        : undefined
    const pkg = await installedPackage(context, unpacked, installation, prepare)
    active = pkg
    errors.loaded(pkg.id)
    const storage = test.uses?.includes("storage")
      ? await storageCheckpoints(context, pkg.id)
      : undefined
    let page: Awaited<ReturnType<typeof installedPage>> | undefined
    let popup: Awaited<ReturnType<typeof openToolbar>> | undefined
    let panel: string | undefined
    let popupFaults: ReturnType<typeof pageFaults> | undefined
    const settings = shortcutSettings(context)
    let preview = false
    const scripts = new Set<string>()
    const tabs = newTabs(context, pkg.id)
    // The registered page each open tab shows, which owns its commands.
    const newTabPages = new Map<number, string>()
    let started = !pkg.previous
    let cold: "stopped" | "triggered" | undefined
    const online = () => network.online
    page = await installedPage(context, pkg, installation, online, cache)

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

    function workerStep(step: Parameters<WorkerFixture["step"]>[0]) {
      if (!worker || pkg.previous) throw new Error("Expected the current instrumented worker")
      return worker.step(step)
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
      if ("command" in control && control.command && step.op === "popup.control")
        await settings.mark()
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
        if (
          step.op !== "page.open" &&
          step.op !== "page.navigate" &&
          step.op !== "popup.open" &&
          step.op !== "newTab.open" &&
          step.op !== "newTab.reload"
        )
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
        case "fixture.disconnect":
        case "fixture.reconnect":
          return network.step(step)
        case "fault.dropReply":
        case "fault.holdReply":
          if (resources.get(step.action)?.type !== "Chrome.WorkerAction")
            throw new Error("Unknown worker action")
          return workerStep(step)
        case "fault.refuseWrite":
        case "fault.storageUnavailable":
        case "fault.expectInjected":
        case "fault.recover":
        case "clock.pause":
        case "clock.advance":
        case "clock.resume":
          return workerStep(step)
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
          page = await installedPage(context, pkg, installation, online, cache)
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
          popupFaults = pageFaults(popup, pkg.id)
          panel = step.popup
          return Observation.cdp
        }
        case "popup.click":
        case "popup.expectText":
          if (!popup || preview) throw new Error("Expected the actual toolbar")
          if (step.op === "popup.click") {
            if (step.command) {
              if (pkg.previous || !validCommand(resources, test, step.command, { panel }))
                throw new Error("Unexpected control owner")
              await settings.mark()
            }
            await storage?.baseline()
          }
          {
            const result = await interactWithPopup(popup, step, false)
            if (step.op === "popup.click" && step.close) {
              await popup[Symbol.asyncDispose]()
              popup = undefined
              panel = undefined
            }
            return result
          }
        case "popup.fault":
          if (!popup || !popupFaults || preview || pkg.previous)
            throw new Error("Expected the current popup")
          await popupFaults(step)
          return Observation.fixture
        case "popup.expectShortcutSettings":
          return { ...Observation.cdp, ...(await settings.expectOpened()) }
        case "browser.restart":
        case "browser.restore":
          throw new Refused("An installed scenario cannot restart its browser.")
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
        case "storage.corrupt":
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
            resources.get(keyId(step.area ?? "local", step.key))?.type !== "Browser.Storage"
          )
            throw new Error("Unknown storage record")
          const changed = await storage.step(step)
          if (
            step.op === "storage.seed" ||
            step.op === "storage.corrupt" ||
            step.op === "storage.checkpoint"
          )
            return Observation.fixture
          return step.op === "storage.expectUnchanged"
            ? Observation.playwright
            : { ...Observation.playwright, changed }
        }
        case "clipboard.expectText":
        case "keyboard.press":
        case "menu.choose":
          throw new Error("Native input is unavailable")
        case "newTab.open":
        case "newTab.click":
        case "newTab.fill":
        case "newTab.expectText":
        case "newTab.expectAttached":
        case "newTab.expectAbsent":
        case "newTab.reload":
        case "newTab.close":
        case "newTab.control":
        case "newTab.dialog":
        case "newTab.media":
        case "newTab.leave":
        case "newTab.fillRecovery":
        case "newTab.fault": {
          if (step.op === "newTab.open") {
            if (popup) throw new Refused("Close the popup first.")
            if (resources.get(step.newTab)?.type !== "Chrome.NewTab")
              throw new Refused("The extension has no new tab page with this id.")
          }
          const click = step.op === "newTab.control" ? step.control : step
          if (
            "command" in click &&
            click.command &&
            (pkg.previous ||
              !validCommand(resources, test, click.command, {
                newTab: newTabPages.get(step.token),
              }))
          )
            throw new Error("Unexpected control owner")
          if (step.op === "newTab.fault" && pkg.previous)
            throw new Error("Expected the current new tab")
          // A change counts only from here, the latest input or document.
          if (
            step.op === "newTab.open" ||
            step.op === "newTab.click" ||
            step.op === "newTab.fill" ||
            step.op === "newTab.reload" ||
            (step.op === "newTab.control" && isInput(step.control.kind))
          ) {
            await storage?.baseline()
            await pkg.beforeTrigger()
          }
          const result = await tabs.step(step)
          if (step.op === "newTab.open") newTabPages.set(step.token, step.newTab)
          return result
        }
        default: {
          // A check neither focuses the page nor closes the popup.
          if (
            popup &&
            step.op !== "page.fetch" &&
            step.op !== "page.expectActive" &&
            step.op !== "page.expectAttached" &&
            step.op !== "page.expectAbsent" &&
            step.op !== "page.expectText"
          )
            throw new Error("Close the popup before using the document")
          if (step.op === "page.press") await storage?.baseline()
          if (
            step.op === "page.open" ||
            step.op === "page.navigate" ||
            step.op === "page.reload" ||
            step.op === "page.back"
          ) {
            scripts.clear()
            await storage?.baseline()
          }
          if (step.op === "page.expectScript" || step.op === "page.expectAction") {
            if (!resources.get(step.script)?.automatic)
              throw new Error("Expected an automatic script")
            if (mainWorld.has(`content/${step.script}.js`))
              throw new Refused(
                "Main-world scripts have no trace hooks, so page.expectScript cannot observe them.",
              )
            if (step.op === "page.expectAction") authorize(step.action, step.script)
          }
          const result = await page.step(step)
          if (step.op === "page.expectScript") scripts.add(step.script)
          return result
        }
      }
    }
    return errors.guard({
      async step(step) {
        page?.check()
        const result = await execute(step)
        // Chrome drops the override for a whole renderer when any debugging
        // session detaches from it, as opening or closing the popup does.
        if (network.online !== undefined) await page?.connection(network.online)
        page?.check()
        return result
      },
      [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
    })
  } catch (error) {
    await cleanup.disposeAsync()
    if (error instanceof Diagnostic) throw error
    throw new Diagnostic(installationIssue("LAPEL_INSTALLATION_SETUP"))
  }
}
