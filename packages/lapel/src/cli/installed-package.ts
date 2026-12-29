import { cp, mkdtempDisposable, readFile, rename } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserContext, CDPSession } from "playwright"
import type { Installation } from "../testing/protocol.ts"
import type { WorkerFixture } from "./fixture-worker.ts"
import { extractPrevious } from "./previous-zip.ts"
import { Diagnostic, installationIssue } from "./protocol.ts"
import { digest } from "./revision.ts"

export interface InstalledPackage extends AsyncDisposable {
  readonly id: string
  readonly root: string
  readonly previous: boolean
  upgrade(): Promise<void>
  expectSameId(): Promise<void>
  terminate(): Promise<void>
  beforeTrigger(): Promise<void>
  expectRunning(): Promise<void>
}

interface Version {
  readonly versionId: string
  readonly scriptURL: string
  readonly runningStatus: string
  readonly status: string
  readonly targetId?: string
}

// The session's permanent listener updates the snapshot before each check.
// Check immediately too: Chrome can emit the transition before its command replies.
async function observe<A>(
  session: CDPSession,
  read: () => A,
  event:
    | "ServiceWorker.workerVersionUpdated"
    | "Target.receivedMessageFromTarget" = "ServiceWorker.workerVersionUpdated",
) {
  const result = Promise.withResolvers<NonNullable<A>>()
  const check = () => {
    const value = read()
    if (value) result.resolve(value)
  }
  const timer = setTimeout(
    () => result.reject(new Error("Could not confirm extension worker transition")),
    4000,
  )
  session.on(event, check)
  try {
    check()
    return await result.promise
  } finally {
    session.off(event, check)
    clearTimeout(timer)
  }
}

async function manifest(root: string) {
  const data = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"))
  if (data?.manifest_version !== 3 || typeof data.version !== "string")
    throw new Error("Expected a Manifest V3 extension")
  const version: string = data.version
  const file = data.background?.service_worker
  if (data.background === undefined) return { version }
  if (typeof file !== "string" || !file.split("/").every((part) => /^[\w@+-][\w@+.-]*$/.test(part)))
    throw new Error("Expected a service worker file in the package")
  return { version, worker: { file, hash: digest(await readFile(join(root, file))) } }
}

// Reading the URL from disk after replacement can return new bytes even when the
// running script is still the previous version. Ask the worker's debugger instead.
async function verifyScript(cdp: CDPSession, targetId: string, url: string, hash: string) {
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId })
  let matched = false
  const receive = (event: { sessionId: string; message: string }) => {
    if (event.sessionId !== sessionId) return
    const { method, params } = JSON.parse(event.message)
    if (
      method === "Debugger.scriptParsed" &&
      params.url === url &&
      !params.hasSourceURL &&
      !params.isLiveEdit &&
      params.hash === hash
    )
      matched = true
  }
  cdp.on("Target.receivedMessageFromTarget", receive)
  try {
    await cdp.send("Target.sendMessageToTarget", {
      sessionId,
      message: JSON.stringify({ id: 1, method: "Debugger.enable" }),
    })
    await observe(cdp, () => matched, "Target.receivedMessageFromTarget")
  } finally {
    cdp.off("Target.receivedMessageFromTarget", receive)
    await cdp.send("Target.detachFromTarget", { sessionId })
  }
}

async function enabled(cdp: CDPSession, root: string, id: string, version: string) {
  const { extensions } = await cdp.send("Extensions.getExtensions")
  const [item] = extensions
  if (
    extensions.length !== 1 ||
    !item?.enabled ||
    item.id !== id ||
    item.path !== root ||
    item.version !== version
  )
    throw new Error("Could not confirm installed package identity")
}

export async function installedPackage(
  context: BrowserContext,
  unpacked: string,
  installation: Installation,
  prepareWorker?: (cdp: CDPSession) => WorkerFixture,
): Promise<InstalledPackage> {
  const browser = context.browser()
  if (!browser) throw new Error("Chrome closed")
  const resources = new AsyncDisposableStack()
  try {
    const scratch = resources.use(await mkdtempDisposable(join(tmpdir(), "lapel-install-")))
    const root = join(scratch.path, "active")
    const previous = installation.previous
    const candidate = previous ? join(scratch.path, "current") : root
    await cp(unpacked, candidate, { recursive: true })
    const current = await manifest(candidate)
    if (previous)
      await extractPrevious(root, previous.sha256).catch(() => {
        throw new Diagnostic(installationIssue("LAPEL_PREVIOUS_ZIP"))
      })
    const first = previous ? await manifest(root) : current

    const cdp = await browser.newBrowserCDPSession()
    resources.defer(async () => {
      if (browser.isConnected()) await cdp.detach()
    })
    const fixture = prepareWorker?.(cdp)
    if (fixture && !current.worker) throw new Error("Expected an extension worker")
    const page = await context.newPage()
    resources.defer(async () => {
      if (!page.isClosed()) await page.close()
    })
    const lifecycle = await context.newCDPSession(page)
    const versions = new Map<string, Version>()
    let cold: "stopping" | "stopped" | "triggered" | "running" | "interrupted" | undefined
    let active: Version | undefined
    lifecycle.on("ServiceWorker.workerVersionUpdated", ({ versions: changes }) => {
      for (const version of changes) {
        versions.set(version.versionId, version)
        if (active?.versionId !== version.versionId) continue
        if (cold === "stopping" && version.runningStatus === "stopped") cold = "stopped"
        if (cold === "stopped" && version.runningStatus !== "stopped") cold = "interrupted"
        if (
          cold === "triggered" &&
          version.runningStatus === "running" &&
          version.status === "activated" &&
          version.scriptURL === active.scriptURL
        )
          cold = "running"
      }
    })
    await lifecycle.send("ServiceWorker.enable")

    async function targets(id: string) {
      const { targetInfos } = await cdp.send("Target.getTargets")
      return targetInfos.filter(
        (t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${id}/`),
      )
    }

    // Chrome reveals the worker only once it runs. Let the verified package
    // finish that start, then restart it with the fixture in place.
    async function prepare(targetId: string, id: string) {
      if (!fixture) return
      await fixture.attach(targetId)
      await Bun.sleep(250)
      await stop()
      cold = "triggered"
      await lifecycle.send("ServiceWorker.startWorker", {
        scopeURL: `chrome-extension://${id}/`,
      })
      await expectRunning()
      await fixture.ready()
    }

    async function load(pkg: Awaited<ReturnType<typeof manifest>>, expectedId?: string) {
      const { id } = await cdp.send("Extensions.loadUnpacked", { path: root })
      if (expectedId !== undefined && expectedId !== id) throw new Error("Extension ID changed")
      await enabled(cdp, root, id, pkg.version)
      // An old target can remain visible while Chrome retires its registration.
      // Prove retirement before checking that only the replacement is live.
      if (active) {
        const old = active.versionId
        await observe(lifecycle, () => {
          const prior = versions.get(old)
          return prior?.status === "redundant" && prior.runningStatus === "stopped"
        })
      }
      if (pkg.worker) {
        const url = `chrome-extension://${id}/${pkg.worker.file}`
        const worker = await observe(lifecycle, () =>
          [...versions.values()].find(
            (v) =>
              v.scriptURL === url &&
              v.status === "activated" &&
              v.runningStatus === "running" &&
              v.targetId &&
              v.versionId !== active?.versionId,
          ),
        )
        const live = await targets(id)
        if (
          !worker.targetId ||
          worker.targetId === active?.targetId ||
          live.length !== 1 ||
          live[0]?.targetId !== worker.targetId ||
          live[0]?.url !== url
        )
          throw new Error("Expected a fresh worker target")
        await verifyScript(cdp, worker.targetId, url, pkg.worker.hash)
        if (active && cold !== "stopped")
          throw new Error("Previous worker restarted during replacement")
        active = worker
        cold = undefined
        if (pkg === current) await prepare(worker.targetId, id)
      } else {
        if ((await targets(id)).length) throw new Error("Expected no extension worker")
        if (active && cold !== "stopped")
          throw new Error("Previous worker restarted during replacement")
        active = undefined
        cold = undefined
      }
      return id
    }

    async function stop() {
      if (cold || !active || versions.get(active.versionId)?.runningStatus !== "running")
        throw new Error("Expected a running extension worker")
      const { versionId } = active
      // Latch even a brief stop followed by a restart in the same event batch.
      cold = "stopping"
      await lifecycle.send("ServiceWorker.stopWorker", { versionId })
      const state = await observe(lifecycle, () => cold !== "stopping" && cold)
      if (state !== "stopped") throw new Error("Worker restarted during termination")
    }

    async function expectRunning() {
      if ((cold !== "triggered" && cold !== "running") || !active)
        throw new Error("Missing cold worker trigger")
      // Chrome can reuse the same target ID on wake. Only a new running event
      // for the exact stopped version can satisfy this observation.
      const { versionId } = active
      await observe(
        lifecycle,
        () => cold === "running" && versions.get(versionId)?.runningStatus === "running",
      )
      cold = undefined
    }

    const id = await load(first)
    let prior = !!previous

    return {
      id,
      root,
      get previous() {
        return prior
      },
      async upgrade() {
        if (!prior) throw new Error("No previous extension to upgrade")
        if (active) await stop()
        // Preserve the unpacked path and profile while replacing every entry.
        // Explicitly load again even when Chrome sees the same manifest version.
        await rename(root, join(scratch.path, "retired"))
        await rename(candidate, root)
        await load(current, id)
        prior = false
      },
      async expectSameId() {
        if (!previous || prior) throw new Error("No completed upgrade")
        await enabled(cdp, root, id, current.version)
      },
      terminate: stop,
      async beforeTrigger() {
        if (!cold) return
        // A queued event can immediately restart a stopped worker. Keep watching
        // through a quiet interval before arming the next navigation or popup.
        await Bun.sleep(250)
        const live = await targets(id)
        if (
          live.length ||
          cold !== "stopped" ||
          !active ||
          versions.get(active.versionId)?.runningStatus !== "stopped"
        )
          throw new Error("Worker woke before its trigger")
        cold = "triggered"
      },
      expectRunning,
      [Symbol.asyncDispose]: () => resources.disposeAsync(),
    }
  } catch (cause) {
    await resources.disposeAsync()
    throw cause
  }
}
