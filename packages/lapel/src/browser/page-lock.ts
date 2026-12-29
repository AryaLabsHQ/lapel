// Startup scripts include this. Keep Effect out of it.

export interface PageLock {
  readonly name: string
  /** Rejects if the browser refuses the lock or it's released first. */
  readonly granted: Promise<void>
  /** Give up the lock, or stop waiting for it. */
  readonly release: () => void
}

export function requestLock(name: string): PageLock {
  const request = new AbortController()
  let release = () => request.abort()
  const granted = new Promise<void>((resolve, reject) => {
    navigator.locks
      .request(name, { signal: request.signal }, () => {
        // Chrome can grant a lock just after its request was aborted.
        request.signal.throwIfAborted()
        return new Promise<void>((done) => {
          release = done
          resolve()
        })
      })
      .catch(reject)
  })
  // Perhaps nobody waits for it.
  granted.catch(() => {})
  return { name, granted, release: () => release() }
}
