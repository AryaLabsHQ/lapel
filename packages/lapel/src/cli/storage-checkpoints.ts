import type { BrowserContext } from "playwright"
import type { BrowserStep } from "../testing/protocol.ts"

type StorageStep = Extract<BrowserStep, { op: `storage.${string}` }>

export interface StorageCheckpoints extends AsyncDisposable {
  baseline(): Promise<void>
  /** True only when the assertion became satisfied since the last baseline. */
  step(input: StorageStep): Promise<boolean>
  beforeUpgrade(): Promise<void>
  afterUpgrade(): Promise<void>
}

interface Checkpoint {
  readonly token: number
  readonly keys: readonly string[]
  digest: string
  changed: boolean
}

// Serialized into the extension's manifest document. Keep the actual values here.
// Only salted fingerprints and change flags accompany the caller's keys across reload.
async function observe({ id, salt, saved }: { id: string; salt: string; saved: Checkpoint[] }) {
  if (chrome.runtime.id !== id || location.href !== `chrome-extension://${id}/manifest.json`)
    throw new Error("Expected an installed extension")
  const { local, sync } = chrome.storage
  let baseline: Record<"local" | "sync", Record<string, unknown>> | undefined
  const checkpoints = new Map(saved.map((entry) => [entry.token, entry]))
  local.onChanged.addListener((changes) => {
    for (const entry of checkpoints.values()) {
      if (entry.keys.some((key) => Object.hasOwn(changes, key))) entry.changed = true
    }
  })

  // Normalize object order only. Preserve JSON types, extra fields and array order.
  function canonical(value: unknown) {
    return JSON.stringify(value, (_, item) =>
      item !== null && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, item[key]]),
          )
        : item,
    )
  }

  function matches(
    input: Exclude<
      Extract<StorageStep, { key: string } | { op: "storage.expectAll" }>,
      { op: "storage.corrupt" }
    >,
    record: Record<string, unknown>,
  ) {
    if (input.op === "storage.expectAll") return canonical(record) === canonical(input.values)
    if (input.op === "storage.expectAbsent") return !Object.hasOwn(record, input.key)
    if (!Object.hasOwn(record, input.key)) return false
    let current = record[input.key]
    // Match the existing versioned record contract without transferring
    // the record out of the browser to matchesStorage.
    if (input.op === "storage.expect") return canonical(current) === canonical(input.record)
    if (input.op === "storage.expectFields") {
      if (
        !current ||
        typeof current !== "object" ||
        Object.keys(current).length !== 2 ||
        !("version" in current) ||
        current.version !== input.version ||
        !("value" in current)
      )
        return false
      const value = current.value
      if (!value || typeof value !== "object" || Array.isArray(value)) return false
      return Object.entries(input.fields).every(([key, expected]) => {
        if (!Object.hasOwn(value, key)) return false
        const actual = Reflect.get(value, key)
        return input.contains.includes(key)
          ? typeof actual === "string" && typeof expected === "string" && actual.includes(expected)
          : actual === expected
      })
    }
    for (const segment of input.path) {
      if (current === null || typeof current !== "object" || !Object.hasOwn(current, segment))
        return false
      if (Array.isArray(current)) {
        if (typeof segment !== "number" && segment !== "length") return false
        current = current[segment]
      } else {
        if (typeof segment !== "string") return false
        current = Reflect.get(current, segment)
      }
    }
    return canonical(current) === canonical(input.expected)
  }

  async function fingerprint(keys: readonly string[]) {
    const values = await local.get([...keys])
    if (!keys.every((key) => Object.hasOwn(values, key))) return undefined
    const bytes = new TextEncoder().encode(salt + canonical(values))
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join(".")
  }

  async function verify(entry: Checkpoint) {
    if (!entry.changed && (await fingerprint(entry.keys)) !== entry.digest) entry.changed = true
    return !entry.changed
  }

  // A restored write during the closed-page interval cannot be observed. Check
  // each boundary and keep listening on the new page before taking its snapshot.
  for (const entry of saved) await verify(entry)

  return {
    async baseline() {
      // The baseline belongs to this document. Only checkpoints survive a reload.
      baseline = undefined
      baseline = { local: await local.get(null), sync: await sync.get(null) }
    },
    async save() {
      const entries = Array.from(checkpoints.values())
      for (const entry of entries) await verify(entry)
      return entries
    },
    async step(input: StorageStep): Promise<boolean | "newMatch"> {
      switch (input.op) {
        case "storage.seed":
          await (input.area === "sync" ? sync : local).set(input.values)
          return true
        case "storage.corrupt": {
          // A mistyped or missing key would exercise a first run instead.
          const area = input.area === "sync" ? sync : local
          const current = await area.get(input.key)
          if (!Object.hasOwn(current, input.key)) return false
          await area.set({ [input.key]: input.value })
          return true
        }
        case "storage.expect":
        case "storage.expectFields":
        case "storage.expectAbsent":
        case "storage.expectAll":
        case "storage.expectRaw": {
          const area = input.area === "sync" ? sync : local
          const record =
            input.op === "storage.expectAll" ? await area.get(null) : await area.get(input.key)
          if (!matches(input, record)) return false
          return baseline && !matches(input, baseline[input.area ?? "local"]) ? "newMatch" : true
        }
        case "storage.checkpoint": {
          const { keys, token } = input
          if (checkpoints.has(token) || !keys.length) return false
          const entry = { token, keys, changed: false, digest: "" }
          checkpoints.set(token, entry)
          const digest = await fingerprint(keys)
          if (!digest) {
            checkpoints.delete(token)
            return false
          }
          entry.digest = digest
          return true
        }
        case "storage.expectUnchanged": {
          const entry = checkpoints.get(input.token)
          return entry !== undefined && verify(entry)
        }
      }
    },
  }
}

export async function storageCheckpoints(
  context: BrowserContext,
  id: string,
): Promise<StorageCheckpoints> {
  const salt = crypto.randomUUID()
  async function open(saved: Checkpoint[]) {
    const page = await context.newPage()
    try {
      await page.goto(`chrome-extension://${id}/manifest.json`, { timeout: 4000 })
      const monitor = await page.evaluateHandle(observe, { id, salt, saved })
      return { page, monitor }
    } catch {
      await page.close()
      throw new Error("Extension storage unavailable")
    }
  }

  let active: Awaited<ReturnType<typeof open>> | undefined = await open([])
  let saved: Checkpoint[] | undefined
  return {
    async baseline() {
      if (!active) throw new Error("No active storage observer")
      try {
        await active.monitor.evaluate((observer) => observer.baseline())
      } catch {
        throw new Error("Extension storage unavailable")
      }
    },
    async beforeUpgrade() {
      if (!active) throw new Error("No active storage observer")
      try {
        saved = await active.monitor.evaluate((observer) => observer.save())
      } catch {
        throw new Error("Extension storage unavailable")
      }
      await active.page.close()
      active = undefined
    },
    async afterUpgrade() {
      if (active || !saved) throw new Error("No pending storage upgrade")
      active = await open(saved)
      saved = undefined
    },
    async step(input) {
      if (!active) throw new Error("No active storage observer")
      const { monitor } = active
      try {
        // Playwright reconstructs objects by assigning individual properties.
        // Send the validated JSON intact, including own "__proto__" keys.
        const json = JSON.stringify(input)
        const check = () =>
          monitor.evaluate((observer, step) => observer.step(JSON.parse(step)), json)
        if (
          input.op === "storage.expectAbsent" ||
          input.op === "storage.expectAll" ||
          input.op === "storage.expectRaw" ||
          input.op === "storage.expect" ||
          input.op === "storage.expectFields"
        ) {
          const until = performance.now() + 4000
          do {
            const result = await check()
            if (result) return result === "newMatch"
            await Bun.sleep(Math.max(0, Math.min(30, until - performance.now())))
          } while (performance.now() < until)
        } else if (await check()) {
          if (input.op !== "storage.expectUnchanged" || !input.millis) return false
          // A background extension document may throttle timers. Keep its event
          // listener live but measure the full observation interval in the driver.
          const until = performance.now() + input.millis
          for (let remaining = input.millis; remaining > 0; remaining = until - performance.now())
            await Bun.sleep(Math.ceil(remaining))
          if (await check()) return false
        }
      } catch {
        // Playwright and Chrome errors can echo private keys or fixture values.
        throw new Error("Extension storage unavailable")
      }
      throw new Error("Extension storage expectation failed")
    },
    async [Symbol.asyncDispose]() {
      saved = undefined
      await active?.page.close()
      active = undefined
    },
  }
}
