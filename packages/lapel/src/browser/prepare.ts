import type { StorageArea } from "../chrome/storage-area.ts"
import { api } from "./platform.ts"

// Runs in a page's startup script, before the page's own. Keep Effect out of it.

/** What the compiler tells a startup script to begin. */
export interface StartupPlan {
  readonly reads: readonly EarlyRead[]
  readonly documents: readonly EarlyDocument[]
}
export interface EarlyRead {
  /** The binding whose first call takes the result. */
  readonly id: string
  readonly area: StorageArea
  readonly keys: readonly string[]
}
export interface EarlyDocument {
  readonly id: string
  /** Starts the name of the lock that says this page is open. */
  readonly prefix: string
}

type Items = Record<string, unknown>
export interface PageLock {
  readonly name: string
  /** False if the browser refused the lock. */
  readonly granted: Promise<boolean>
  readonly release: () => void
}

/** What the page's own script takes over. Each result goes to the first that asks. */
export interface Startup {
  readonly takeLock: (id: string) => PageLock | undefined
  /** Resolves to undefined if the read failed or its keys have changed since it began. */
  readonly takeRead: (id: string) => Promise<Items | undefined> | undefined
  /** Forget reads of these keys. */
  readonly drop: (area: string, keys: readonly string[]) => void
  /** The page's script runs, so an error no longer means that it can't. */
  readonly loaded: () => void
  /** Let go of everything that hasn't been taken. */
  readonly release: () => void
}

// Content scripts share the code that looks for this. A page's element can't be named like a symbol.
const key = Symbol.for("lapel:startup")
const scope = globalThis as { [key]?: Startup }

/** Undefined where nothing was prepared. */
export const startup = () => scope[key]

function lockPage(name: string): PageLock {
  const request = new AbortController()
  let release = () => request.abort()
  const granted = new Promise<boolean>((resolve) => {
    navigator.locks
      .request(
        name,
        { signal: request.signal },
        () =>
          new Promise<void>((done) => {
            release = done
            resolve(true)
          }),
      )
      .catch(() => resolve(false))
  })
  return { name, granted, release: () => release() }
}

function begin(plan: StartupPlan): Startup {
  const { storage } = api()
  const reads = new Map<string, EarlyRead & { taken: boolean; items: Promise<Items | undefined> }>()
  const locks = new Map<string, PageLock & { taken: boolean }>()
  const abandoned = new AbortController()

  const drop = (area: string, keys: readonly string[]) => {
    for (const [id, read] of reads)
      if (read.area === area && read.keys.some((key) => keys.includes(key))) reads.delete(id)
    settle()
  }
  const changed = (changes: object, area: string) => drop(area, Object.keys(changes))
  /** A document's listener takes over from this one, so it stays until the document closes. */
  function settle() {
    if (!reads.size && !locks.size) storage.onChanged.removeListener(changed)
  }
  function release() {
    abandoned.abort()
    reads.clear()
    for (const lock of [...locks.values()]) if (!lock.taken) lock.release()
    settle()
  }

  for (const { id, prefix } of plan.documents) {
    const lock = lockPage(prefix + crypto.randomUUID())
    const free = () => {
      lock.release()
      locks.delete(id)
      settle()
    }
    locks.set(id, { ...lock, release: free, taken: false })
  }
  // Before the reads, so no change can fall between them.
  storage.onChanged.addListener(changed)
  for (const read of plan.reads) {
    const items = storage[read.area].get([...read.keys]).catch(() => undefined)
    reads.set(read.id, { ...read, items, taken: false })
  }

  const { signal } = abandoned
  addEventListener("pagehide", release, { signal })
  const loading = new AbortController()
  // The page's script is missing or threw. Other resources fail without stopping it.
  addEventListener(
    "error",
    (event) => {
      if (event instanceof ErrorEvent || event.target instanceof HTMLScriptElement) release()
    },
    { capture: true, signal: loading.signal },
  )

  return {
    takeLock: (id) => {
      const lock = locks.get(id)
      if (!lock || lock.taken) return
      lock.taken = true
      return lock
    },
    takeRead: (id) => {
      const read = reads.get(id)
      if (!read || read.taken) return
      read.taken = true
      return read.items.then((items) => {
        const fresh = reads.get(id) === read
        reads.delete(id)
        settle()
        return fresh ? items : undefined
      })
    },
    drop,
    loaded: () => loading.abort(),
    release,
  }
}

export function prepare(plan: StartupPlan) {
  try {
    scope[key] = begin(plan)
  } catch {
    // The page does this work itself, and reports what's wrong with it.
  }
}
