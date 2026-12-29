import type { Condition } from "../testing/benchmark.ts"

export interface ObserverInput {
  /** Watch only documents whose address starts with this. */
  readonly address: string
  readonly binding: string
  readonly milestones: Readonly<Record<string, readonly Condition[]>>
  readonly ready: readonly Condition[]
}

export type ObserverMessage =
  | { readonly type: "installed"; readonly late: boolean }
  /** Only the debugger can open a closed shadow root. */
  | { readonly type: "closed"; readonly host: number }
  | { readonly type: "invalid"; readonly condition: string }
  | { readonly type: "done"; readonly times: Readonly<Record<string, number>> }

export interface Observer {
  host(token: number): Element | undefined
  adopt(token: number, root: ShadowRoot): void
  retry(token: number): void
  unmet(): string[]
}

export const observerName = "lapelBenchmark"

/**
 * Serialized into its own isolated world before the page's scripts run. It shares the page's DOM
 * and clock, and nothing else: the page can't see it and no built file changes.
 */
export function observeStartup({ address, binding, milestones, ready }: ObserverInput) {
  if (window.top !== window || !location.href.startsWith(address)) return
  const send = (message: ObserverMessage) =>
    Reflect.get(globalThis, binding)(JSON.stringify(message))
  const times: Record<string, number> = {}
  const hosts: Element[] = []
  const closed = new Map<Element, ShadowRoot | undefined>()
  const watched = new Set<Node>()

  function mark(name: string) {
    times[name] ??= performance.now()
  }
  const changes = new MutationObserver(check)
  function watch(root: Node) {
    if (watched.has(root)) return
    watched.add(root)
    changes.observe(root, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    })
    root.addEventListener("focusin", check, true)
  }

  function rootOf(within: string | undefined): Document | ShadowRoot | undefined {
    if (within === undefined) return document
    const host = document.querySelector(within)
    if (!host) return
    const root = host.shadowRoot ?? closed.get(host)
    if (root) watch(root)
    else if (!closed.has(host)) {
      closed.set(host, undefined)
      send({ type: "closed", host: hosts.push(host) - 1 })
    }
    return root
  }

  /** Indented markup shouldn't change what an element says. */
  const words = (text: string) => text.replace(/\s+/g, " ").trim()

  /** The first check that fails, by its name in the condition. */
  function failing(condition: Condition) {
    const root = rootOf(condition.within)
    if (!root) return "within"
    const found = root.querySelectorAll(condition.selector)
    const [element] = found
    if (!element) return "selector"
    if (found.length < (condition.atLeast ?? 1)) return "atLeast"
    if (condition.visible !== false && !element.checkVisibility({ visibilityProperty: true }))
      return "visible"
    if (condition.focused && root.activeElement !== element) return "focused"
    if (
      condition.editable &&
      !(element instanceof HTMLElement && element.isContentEditable) &&
      !element.matches("input:read-write, textarea:read-write")
    )
      return "editable"
    if (condition.enabled && element.matches(':disabled, [aria-disabled="true"]')) return "enabled"
    if (condition.text !== undefined) {
      const [text, wanted] = [words(element.textContent ?? ""), words(condition.text)]
      if (condition.contains ? !text.includes(wanted) : text !== wanted) return "text"
    }
    return
  }
  const holds = (conditions: readonly Condition[]) =>
    conditions.every((condition) => failing(condition) === undefined)

  function check() {
    for (const [name, conditions] of Object.entries(milestones))
      if (times[name] === undefined && holds(conditions)) mark(name)
    if (times.ready !== undefined || !holds(ready)) return
    mark("ready")
    requestAnimationFrame(() => {
      // A message posted from the frame callback arrives once that frame has been drawn.
      const { port1, port2 } = new MessageChannel()
      port1.onmessage = () => mark("shown")
      port2.postMessage(null)
    })
    settle()
  }

  /** Chrome reports the first paint a little after drawing it, and never for an empty page. */
  const painted = new Promise<void>((resolve) => {
    const paints = new PerformanceObserver((list) => {
      const [paint] = list.getEntriesByName("first-contentful-paint")
      if (!paint) return
      times.contentful = paint.startTime
      paints.disconnect()
      resolve()
    })
    paints.observe({ type: "paint", buffered: true })
  })

  function settle() {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (document.fonts.status !== "loaded") return void document.fonts.ready.then(settle)
        // The frame's own drawing and its shown message come after this callback.
        setTimeout(finish)
      }),
    )
  }

  async function finish() {
    mark("settled")
    changes.disconnect()
    await Promise.race([painted, new Promise((resolve) => setTimeout(resolve, 500))])
    const [navigation] = performance.getEntriesByType("navigation")
    if (navigation instanceof PerformanceNavigationTiming && navigation.domContentLoadedEventEnd)
      times.scripts = navigation.domContentLoadedEventEnd
    send({ type: "done", times })
  }

  const observer: Observer = {
    host: (token) => hosts[token],
    adopt(token, root) {
      const host = hosts[token]
      if (host) closed.set(host, root)
      check()
    },
    // The host had no root yet, so ask again after its next change.
    retry(token) {
      const host = hosts[token]
      if (host) closed.delete(host)
    },
    unmet: () =>
      ready.flatMap((condition, index) => {
        const reason = failing(condition)
        return reason === undefined ? [] : [`ready[${index}].${reason}`]
      }),
  }
  Reflect.set(globalThis, observerName, observer)

  for (const [name, conditions] of Object.entries({ ...milestones, ready }))
    for (const [index, { selector, within }] of conditions.entries())
      for (const [field, value] of Object.entries({ selector, within }))
        try {
          if (value !== undefined) document.createDocumentFragment().querySelector(value)
        } catch {
          send({ type: "invalid", condition: `${name}[${index}].${field}` })
          return
        }
  // Anything but a loading document may have run its scripts before this one.
  send({ type: "installed", late: document.readyState !== "loading" })
  watch(document)
  // Styles, layout and properties can change what holds without a mutation.
  const frame = () => {
    if (times.ready !== undefined) return
    check()
    requestAnimationFrame(frame)
  }
  frame()
}
