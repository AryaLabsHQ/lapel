import { expect, test } from "bun:test"
import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { createContext, runInContext, Script } from "node:vm"
import { Extension } from "@lapeljs/core"
import { build, plan } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import { Effect } from "effect"
import { Probe } from "./main-world-probe.ts"
import { Refused } from "./main-world-worker.ts"
import { automatic, Reader } from "./resources.ts"

const extension = (roots: Extension.Definition["roots"]) =>
  Extension.at(Extension.make("Demo", { name: "Demo", version: "1" }, roots), import.meta.url)

test("the manifest asks for Chrome 111 only when a script runs in the page's world", async () => {
  const isolated = await Effect.runPromise(plan(extension(Reader)))
  expect(isolated.manifest.minimum_chrome_version).toBe("106")
  expect(isolated.manifest.content_scripts?.[0]).not.toHaveProperty("world")
  const mixed = await Effect.runPromise(plan(extension(Effect.all([Reader, Probe]))))
  expect(mixed.manifest.minimum_chrome_version).toBe("111")
  expect(mixed.manifest.content_scripts).toEqual([
    {
      matches: ["https://example.test/*"],
      js: ["content/Probe.js"],
      run_at: "document_start",
      world: "MAIN",
    },
    {
      matches: ["https://example.test/*"],
      js: ["content/Reader.js"],
      run_at: "document_start",
    },
  ])
  expect(mixed.manifest.permissions).toEqual([])
  expect(mixed.manifest.background).toBeUndefined()
})

test("a page-world script cannot be named as a worker caller or take bindings", async () => {
  const roots = Effect.all([Probe, Refused])
  const error = await Effect.runPromise(Effect.flip(plan(extension(roots))))
  expect(error.details).toMatchObject({ code: "LAPEL_ACTION_CALLER", resource: "Refused/Visit" })
  expect(() =>
    // @ts-expect-error JavaScript callers must not hand the page's world any bindings.
    Probe.implement({ uses: {}, run: () => Effect.void }),
  ).toThrow("without bindings")
})

/** Run a compiled entry in a bare page, noting any reach for extension APIs. */
function inject(source: string) {
  type Transition = { readonly isTrusted: boolean; readonly persisted: boolean }
  const listeners = new Set<(event: Transition) => void>()
  const touched: string[] = []
  const document = { title: "" }
  const context = createContext({
    AbortController,
    clearTimeout,
    document,
    queueMicrotask,
    setImmediate,
    setTimeout,
    window: {
      addEventListener(
        name: string,
        listener: (event: Transition) => void,
        { signal }: { signal: AbortSignal },
      ) {
        if (name !== "pagehide") throw new Error(`Unexpected ${name} listener`)
        listeners.add(listener)
        signal.addEventListener("abort", () => listeners.delete(listener))
      },
    },
  })
  for (const name of ["chrome", "browser"]) {
    Object.defineProperty(context, name, { get: () => void touched.push(name) })
  }
  const globals = () => runInContext("Reflect.ownKeys(globalThis).map(String)", context) as string[]
  const before = new Set(globals())
  new Script(source).runInContext(context)
  return {
    document,
    listeners,
    touched,
    added: globals().filter((name) => !before.has(name)),
    pagehide: (persisted: boolean, isTrusted = true) => {
      for (const listener of listeners) listener({ persisted, isTrusted })
    },
  }
}

test("a compiled page-world entry leaves no extension trace and ends with the document", async () => {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "main-"))
  const outdir = join(temp.path, "dist")
  for (const options of [{}, { devRevision: "a".repeat(64) }]) {
    await Effect.runPromise(build(extension(Probe), { outdir, ...options }))
    const source = await Bun.file(join(outdir, "content/Probe.js")).text()
    // Trace hooks and page-wide symbols are the only ways an entry could show itself.
    for (const marker of ["__LAPEL", 'Symbol.for("lapel', "lapel:loaded", "lapel:shadow"]) {
      expect(source).not.toContain(marker)
    }
    const page = inject(source)
    expect(page.document.title).toBe("started")
    expect(page.touched).toEqual([])
    expect(page.added.filter((name) => /lapel/i.test(name))).toEqual([])
    // A page script cannot end the scope, and the back-forward cache preserves it.
    page.pagehide(false, false)
    page.pagehide(true)
    expect(page.document.title).toBe("started")
    page.pagehide(false)
    expect(page.document.title).toBe("released")
    expect(page.listeners.size).toBe(0)
  }
})

test("broad page-world matches need a reason like any automatic script", async () => {
  const props = { ...automatic, world: "main", matches: ["<all_urls>"] } as const
  const wide = Chrome.ContentScript("Wide", { ...props, entry: "./missing.ts" })
  const error = await Effect.runPromise(Effect.flip(plan(extension(wide))))
  expect(error.details).toMatchObject({ code: "LAPEL_CONTENT_CONTRACT", resource: "Wide" })
})
