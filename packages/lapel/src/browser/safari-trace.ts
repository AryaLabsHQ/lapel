import { Option } from "effect"
import { decodeObservation, ivBytes, type SafariObservation } from "../cli/safari/trace-protocol.ts"

type Observation = typeof SafariObservation.Type
declare const browser: {
  runtime: {
    id: string
    sendMessage(message: Observation): Promise<unknown>
    onMessage: {
      addListener(
        receive: (message: unknown, sender: { id?: string; tab?: { id?: number } }) => void,
      ): void
    }
  }
}

let sequence = 0
function observe(data: Observation["data"]): Observation {
  return { _tag: "lapel/SafariObservation", time: Date.now(), sequence: sequence++, data }
}

// An isolated content world never receives the session key or contacts loopback.
export function safariContentTrace(data: Observation["data"]) {
  void browser.runtime.sendMessage(observe(data)).catch(() => {})
}

export function safariTrace(nonce: string, relay: boolean) {
  // An unavailable observation channel must not prevent the extension loading.
  if (!globalThis.crypto?.subtle) return () => {}
  const [port, secret] = nonce.split(":")
  if (!port || !/^\d{1,5}$/.test(port) || !secret) throw new Error("Invalid Safari trace session")
  const bytes = Uint8Array.from(atob(secret), (char) => char.charCodeAt(0))
  const key = crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt"])

  // A stale copy could outlive the listener and reach a recycled port. Send
  // only authenticated ciphertext, with no key in the URL, headers or body.
  async function send(item: Observation) {
    const iv = crypto.getRandomValues(new Uint8Array(ivBytes))
    const clear = new TextEncoder().encode(JSON.stringify(item))
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key, clear)
    const body = new Uint8Array(ivBytes + sealed.byteLength)
    body.set(iv)
    body.set(new Uint8Array(sealed), ivBytes)
    const post = () =>
      fetch(`http://127.0.0.1:${port}/trace`, {
        method: "POST",
        body,
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
      })
    try {
      await post()
    } catch {
      // Retry only the worker's startup notice after a transient network
      // failure. The sink deduplicates this identical encrypted packet.
      if (item.data.host !== "worker" || "trace" in item.data) return
      await new Promise((resolve) => setTimeout(resolve, 250))
      await post()
    }
  }

  if (relay) {
    const { runtime } = browser
    runtime.onMessage.addListener((message, sender) => {
      if (!sender.id || sender.id !== runtime.id || sender.tab?.id === undefined) return
      const item = decodeObservation(message)
      if (Option.isSome(item) && item.value.data.host === "content")
        void send(item.value).catch(() => {})
    })
  }
  return (data: Observation["data"]) => {
    void send(observe(data)).catch(() => {})
  }
}
