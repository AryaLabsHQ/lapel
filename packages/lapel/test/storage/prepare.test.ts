import { afterEach, expect, test } from "bun:test"
import { mkdtempDisposableSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Extension } from "@lapeljs/core"
import * as Browser from "@lapeljs/core/browser"
import { build } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect, Fiber, Schema } from "effect"
import { Bindings, resolve } from "../../src/binding.ts"
import { requestLock } from "../../src/browser/page-lock.ts"
import { prepare, type StartupPlan, startup } from "../../src/browser/prepare.ts"
import { planStartup } from "../../src/chrome/preparation.ts"
import { browserRecovery } from "../../src/chrome/recovery.ts"
import {
  Background,
  Badge,
  NewTab,
  Popup,
  Preferences,
  Probe,
  SettingsStore,
} from "./durable/resources.ts"
import { Unused } from "./durable/unused.ts"

async function output(
  root: Extension.Definition["roots"],
  target: Extension.Target = Chrome.Target(),
) {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "prepare-"))
  const outdir = join(temp.path, "dist")
  const extension = Extension.at(
    Extension.make("Demo", { name: "Demo", version: "1", targets: [target] }, root),
    new URL("./durable/extension.ts", import.meta.url).href,
  )
  await Effect.runPromise(build(extension, { outdir, target: target.name }))
  return Object.fromEntries(
    readdirSync(outdir, { recursive: true, encoding: "utf8" })
      .filter((name) => /\.(html|js|json)$/.test(name))
      .map((name) => [name, readFileSync(join(outdir, name), "utf8")]),
  )
}

test("a page's startup script comes before everything it would wait for", async () => {
  const files = await output(NewTab)
  const html = files["newtab.html"] ?? ""
  const order = [
    "<meta charset",
    '<script src="newtab-startup.js"></script>',
    "<title>",
    "newtab.js",
  ]
  const places = order.map((part) => html.indexOf(part))
  expect(places).toEqual(places.toSorted((a, b) => a - b))
  expect(places).not.toContain(-1)

  const script = files["newtab-startup.js"] ?? ""
  expect(script.length).toBeLessThan(3000)
  expect(script).toContain('"draft:"')
  expect(script).not.toMatch(/\bimport\b|\bexport\b/)
  // Preparing asks for nothing that the page doesn't use anyway.
  expect(JSON.parse(files["manifest.json"] ?? "")).toMatchObject({ permissions: ["storage"] })
})

test("only a page that prepares something looks for what was prepared", async () => {
  const files = await output(Effect.all([NewTab, Background, Badge, Probe, Popup]))
  const looking = Object.keys(files).filter((name) => files[name]?.includes("lapel:startup"))
  expect(looking.sort()).toEqual(["newtab-startup.js", "newtab.js", "popup-startup.js", "popup.js"])
})

test.each([
  ["Firefox", Firefox.Target({ id: "demo@lapel.example" })],
  ["Safari", Safari.Target()],
])("a %s popup prepares its preferences", async (_, target) => {
  const files = await output(Popup, target)
  expect(files["popup.html"]).toContain('<script src="popup-startup.js"></script>')
  expect(files["popup-startup.js"]).toContain('"StorageRecord/Settings/read"')
})

test("a page can prepare only what its commands use", async () => {
  const demo = Extension.at(
    Extension.make("Demo", { name: "Demo", version: "1", targets: [Chrome.Target()] }, Unused),
    new URL("./durable/extension.ts", import.meta.url).href,
  )
  const binding = "StorageRecord/Settings/read"
  expect(await Effect.runPromise(Effect.flip(Extension.plan(demo)))).toMatchObject({
    message: expect.stringContaining(`No command or subscription uses ${binding}`),
    details: { code: "LAPEL_PREPARE", resource: "Unused", binding },
  })
  // What someone without type checking could write.
  for (const list of [[Preferences], [null], [SettingsStore.write], "session"])
    expect(
      Effect.runSync(Effect.flip(Effect.gen(() => planStartup("Demo", list, [binding])))),
    ).toMatchObject({ details: { code: "LAPEL_PREPARE", resource: "Demo" } })
})

const globals = ["chrome", "document", "navigator"] as const
const originals = globals.map((name) => Object.getOwnPropertyDescriptor(globalThis, name))
afterEach(() => {
  startup()?.release()
  Reflect.deleteProperty(globalThis, Symbol.for("lapel:startup"))
  for (const [index, name] of globals.entries()) {
    const original = originals[index]
    if (original) Object.defineProperty(globalThis, name, original)
    else Reflect.deleteProperty(globalThis, name)
  }
})
const define = (name: (typeof globals)[number], value: unknown) =>
  Object.defineProperty(globalThis, name, { configurable: true, value })

const Size = Browser.Storage("size", { version: 1, schema: Schema.Number })
const stored = (value: number) => ({ size: { version: 1, value } })

/** Chrome's storage, which tells pages of a change only when asked to. */
function browser(items: Record<string, unknown>) {
  const listeners = new Set<(changes: object, area: string) => void>()
  let reads = 0
  let broken = false
  define("chrome", {
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          reads++
          if (broken) throw new Error("Broken")
          return structuredClone(
            Object.fromEntries(
              Object.entries(items).filter(([key]) => [keys].flat().includes(key)),
            ),
          )
        },
        set: async (next: object) => void Object.assign(items, next),
        remove: async (keys: string[]) => {
          for (const key of keys) Reflect.deleteProperty(items, key)
        },
      },
      onChanged: {
        addListener: (listener: (changes: object, area: string) => void) => listeners.add(listener),
        removeListener: (listener: (changes: object, area: string) => void) =>
          listeners.delete(listener),
      },
    },
  })
  const size = Effect.runSync(
    Effect.provideService(
      resolve({ read: Size.read, write: Size.write, remove: Size.remove }, "popup"),
      Bindings,
      {
        mode: "live",
        host: "popup",
        allowed: new Set(["Storage/size/read", "Storage/size/write", "Storage/size/remove"]),
      },
    ),
  )
  return {
    size,
    listeners,
    reads: () => reads,
    breakReads: (value: boolean) => (broken = value),
    announce: (changes: object, area = "local") =>
      listeners.forEach((listener) => listener(changes, area)),
  }
}
const early: StartupPlan = {
  reads: [{ id: "Storage/size/read", area: "local", keys: ["size"] }],
  documents: [],
}

test("the first read takes what startup read, and later ones ask again", async () => {
  const items: Record<string, unknown> = stored(1)
  const { size, listeners, reads } = browser(items)
  prepare(early)
  expect([reads(), listeners.size]).toEqual([1, 1])
  expect(await Effect.runPromise(size.read())).toBe(1)
  expect([reads(), listeners.size]).toEqual([1, 0])
  Object.assign(items, stored(2))
  expect(await Effect.runPromise(size.read())).toBe(2)
  expect(reads()).toBe(2)
})

test("a change makes an early read stale, even while the page waits for it", async () => {
  const items: Record<string, unknown> = stored(1)
  const { size, announce, reads } = browser(items)
  prepare(early)
  announce({ other: {} })
  announce({ size: {} }, "sync")
  const waiting = Effect.runPromise(size.read())
  Object.assign(items, stored(2))
  announce({ size: {} })
  expect(await waiting).toBe(2)
  expect(reads()).toBe(2)
})

test("the page's own writes make an early read stale before the browser announces them", async () => {
  const { size, reads } = browser(stored(1))
  prepare(early)
  await Effect.runPromise(size.write(2))
  expect(await Effect.runPromise(size.read())).toBe(2)
  expect(reads()).toBe(2)

  prepare(early)
  await Effect.runPromise(size.remove())
  expect(await Effect.runPromise(Effect.flip(size.read()))).toMatchObject({ reason: "Missing" })
})

test("an early read that failed is made again", async () => {
  const { size, breakReads, reads } = browser(stored(1))
  breakReads(true)
  prepare(early)
  await Bun.sleep(0)
  breakReads(false)
  expect(await Effect.runPromise(size.read())).toBe(1)
  expect(reads()).toBe(2)
})

test("a page whose browser lacks these APIs starts without them", () => {
  define("chrome", {})
  prepare(early)
  expect(startup()).toBeUndefined()
})

/** Grants a lock when told to, though its request may have been aborted, as Chrome does. */
function locks() {
  const pending: (() => void)[] = []
  const held = new Set<string>()
  define("navigator", {
    locks: {
      request: (name: string, _: object, run: () => Promise<void>) =>
        new Promise<void>((resolve, reject) => {
          pending.push(() => {
            held.add(name)
            const done = Promise.resolve().then(run)
            void done.catch(() => {}).then(() => held.delete(name))
            done.then(resolve, reject)
          })
        }),
    },
  })
  const grant = async () => {
    for (const next of pending.splice(0)) next()
    await Bun.sleep(1)
  }
  return { held, grant }
}

test("a lock granted after its request was aborted isn't kept", async () => {
  const { held, grant } = locks()
  const lock = requestLock("late")
  lock.release()
  await grant()
  expect(held.size).toBe(0)
  expect(await lock.granted.then(String, () => "refused")).toBe("refused")

  define("document", new EventTarget())
  const { hold } = browserRecovery("StorageRecord/document/Saved/note")
  const waiting = Effect.runFork(Effect.scoped(Effect.andThen(hold("shared"), Effect.never)))
  await Bun.sleep(1)
  await Effect.runPromise(Fiber.interrupt(waiting))
  await grant()
  expect(held.size).toBe(0)

  const kept = requestLock("kept")
  await grant()
  await kept.granted
  expect([...held]).toEqual(["kept"])
  kept.release()
  await Bun.sleep(1)
  expect(held.size).toBe(0)
})
