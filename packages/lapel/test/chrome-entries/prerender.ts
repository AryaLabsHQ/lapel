import { mock, vi } from "bun:test"

type Transition = { isTrusted: boolean; persisted?: boolean }

/** A fixture page that Chrome has not shown yet. Restore globals and timers after each test. */
export function prerender() {
  vi.useFakeTimers()
  const events = new Map<string, (event: Transition) => void>()
  const target = {
    addEventListener(
      name: string,
      listener: (event: Transition) => void,
      { signal }: { signal: AbortSignal },
    ) {
      events.set(name, listener)
      signal.addEventListener("abort", () => events.delete(name))
    },
    removeEventListener(name: string) {
      events.delete(name)
    },
  }
  const page = { ...target, prerendering: true }
  const runtime = {
    id: "test-extension",
    sendMessage: mock(async () => ({ _tag: "Success", value: null })),
    onMessage: { addListener: mock(() => {}), removeListener: mock(() => {}) },
  }
  vi.stubGlobal("document", page)
  vi.stubGlobal("window", { ...target, setInterval, clearInterval })
  vi.stubGlobal("chrome", { runtime })
  const activate = (isTrusted = true) => events.get("prerenderingchange")?.({ isTrusted })
  const leave = () => events.get("pagehide")?.({ isTrusted: true, persisted: false })
  return { page, runtime, activate, leave, events }
}
