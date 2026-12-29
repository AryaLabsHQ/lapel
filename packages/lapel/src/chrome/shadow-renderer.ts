import { Effect, Exit, Scope } from "effect"
import { BrowserHost } from "effect/ui/html"
import { type ContentLifetime, start } from "../browser/startup.ts"
import type { Startup } from "./host.ts"
import type { ShadowMount } from "./shadow.ts"

export const renderComponent = BrowserHost.mountEffect

const mounts = Symbol.for("lapel:shadow-mounts")
type Render = (root: HTMLElement, close: () => void) => Startup
type Page = Document & { [mounts]?: Map<string, () => void> }

function attach(page: Page, mount: ShadowMount, close: () => void, render: Render): Startup {
  return Effect.gen(function* () {
    const host = page.createElement(mount.host)
    const replaces = mount.placement === "page"
    const inline = replaces || mount.placement === "inline"
    const style = host.style
    style.setProperty("all", "initial", "important")
    style.setProperty("display", "block", "important")
    if (!inline) {
      style.setProperty("position", "fixed", "important")
      style.setProperty("inset", "0", "important")
    }
    style.setProperty(
      "pointer-events",
      mount.pointerEvents ?? (inline ? "auto" : "none"),
      "important",
    )
    style.setProperty("z-index", String(mount.zIndex ?? 2147483000), "important")
    const shadow = host.attachShadow({ mode: mount.mode ?? "closed" })
    for (const text of mount.styles ?? []) {
      const sheet = page.createElement("style")
      sheet.textContent = text
      shadow.append(sheet)
    }
    const root = page.createElement("div")
    root.id = mount.root
    shadow.append(root)
    // Observe just the parent chain. Busy pages can mutate thousands of descendants every second.
    const observer = new MutationObserver(() => {
      if (!host.isConnected || host.parentNode !== page.body || root.parentNode !== shadow) close()
    })
    const original = replaces ? [...page.body.childNodes] : []
    const detach = Effect.sync(() => {
      observer.disconnect()
      // Put the page back only where the host still stands in for it. A page that
      // has since replaced its own content keeps what it chose.
      if (replaces && host.parentNode === page.body) host.replaceWith(...original)
      else host.remove()
    })
    if (replaces) page.body.replaceChildren(host)
    else page.body.append(host)
    for (const parent of [page, page.documentElement, page.body, shadow])
      observer.observe(parent, { childList: true })
    // Remove the visible host before waiting for any component finalizers.
    yield* render(root, close).pipe(Effect.ensuring(Effect.addFinalizer(() => detach)))
  })
}

/** The entry owns its mount, including any pending wait for the document at document_start. */
export function mountShadow(
  id: string,
  mount: ShadowMount,
  lifetime: ContentLifetime["Service"] | undefined,
  render: Render,
): Startup {
  return Effect.gen(function* () {
    const page: Page = document
    page[mounts] ??= new Map()
    const current = page[mounts]
    current.get(id)?.()
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential")
    // Release the entry's own revocation timer too. A standalone setup only owns its child scope.
    const close =
      lifetime?.close ??
      (() => {
        Effect.runFork(Scope.close(scope, Exit.void))
      })
    current.set(id, close)
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        if (current.get(id) === close) current.delete(id)
      }),
    )
    const run = attach(page, mount, close, render)
    // The parser would add the rest of a loading page after an overlay that replaced its start.
    const parsed = () =>
      !!page.body && (mount.placement !== "page" || page.readyState !== "loading")
    if (parsed()) return yield* Scope.provide(run, scope)
    const release = () => {
      ready.disconnect()
      page.removeEventListener("readystatechange", check)
    }
    const check = () => {
      if (!parsed()) return
      release()
      if (current.get(id) !== close || (lifetime && !lifetime.active())) return
      try {
        start(run, scope)
      } catch (error) {
        close()
        throw error
      }
    }
    const ready = new MutationObserver(check)
    yield* Scope.addFinalizer(scope, Effect.sync(release))
    ready.observe(page, { childList: true, subtree: true })
    page.addEventListener("readystatechange", check)
  })
}
