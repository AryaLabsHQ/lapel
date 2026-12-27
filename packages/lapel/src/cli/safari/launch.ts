import { connectSafari } from "./protocol.ts"

function running(child: Bun.Subprocess) {
  return child.exitCode === null && child.signalCode === null
}

async function stop(child: Bun.Subprocess) {
  if (running(child)) child.kill()
  const force = setTimeout(() => {
    if (running(child)) child.kill("SIGKILL")
  }, 3000)
  try {
    await child.exited
  } finally {
    clearTimeout(force)
  }
}

const httpService =
  "/System/Library/PrivateFrameworks/WebDriver.framework/Versions/A/XPCServices/com.apple.WebDriver.HTTPService.xpc/Contents/MacOS/com.apple.WebDriver.HTTPService"

function processIdentity(pid: string) {
  const identity = Bun.spawnSync(["/bin/ps", "-p", pid, "-o", "uid=", "-o", "comm="], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 2000,
  })
  return identity.exitCode === 0 ? identity.stdout.toString() : ""
}

// Safari 27 delegates the listener to an XPC service owned by launchd.
// Only accept the exact OS service for this user, never a matching process
// name or a listener that happens to answer WebDriver requests.
export function ownsSafariPort(
  report: string,
  port: number,
  child: number,
  uid: number,
  inspect = processIdentity,
) {
  const fields = report.split("\n")
  const owners = fields.filter((field) => field.startsWith("p"))
  const pid = /^p([1-9]\d*)$/.exec(owners[0] ?? "")?.[1]
  if (!pid || owners.length !== 1 || !fields.includes(`u${uid}`)) return false
  const addresses = fields.filter((field) => field.startsWith("n"))
  const loopback = `n127.0.0.1:${port}`
  if (
    !addresses.includes(loopback) ||
    addresses.some((address) => address !== loopback && address !== `n[::1]:${port}`)
  )
    return false
  if (pid === String(child)) return true
  const [user, executable, ...extra] = inspect(pid).trim().split(/\s+/)
  return user === String(uid) && executable === httpService && !extra.length
}

// SafariDriver cannot inherit a reserved listener. Check the actual owner
// before sending a request, even if another process wins the port race.
async function listening(child: Bun.Subprocess, port: number) {
  const check = Bun.spawn(
    ["/usr/sbin/lsof", "-nP", "-a", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpun"],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 2000 },
  )
  const [status, result] = await Promise.all([check.exited, new Response(check.stdout).text()])
  const uid = process.getuid?.()
  return status === 0 && uid !== undefined && ownsSafariPort(result, port, child.pid, uid)
}

export async function connectDriver(child: Bun.Subprocess, port: number) {
  const resources = new AsyncDisposableStack()
  // Bun can exit on interruption before an in-flight CLI promise unwinds.
  // The exit event is synchronous and may only signal our own live handle.
  const onExit = () => {
    if (running(child)) child.kill()
  }
  process.once("exit", onExit)
  resources.defer(() => {
    process.off("exit", onExit)
  })
  resources.defer(() => stop(child))
  const lifetime = new AbortController()
  const closed = child.exited.then(() => lifetime.abort())
  try {
    const deadline = performance.now() + 10_000
    while (running(child) && !(await listening(child, port))) {
      if (performance.now() >= deadline) throw new Error("SafariDriver startup timed out")
      await Bun.sleep(100)
    }
    if (!running(child)) throw new Error("SafariDriver exited during startup")
    const safari = resources.use(await connectSafari(`http://127.0.0.1:${port}`, lifetime.signal))
    return { safari, closed, [Symbol.asyncDispose]: () => resources.disposeAsync() }
  } catch (error) {
    await resources.disposeAsync()
    throw error
  }
}

export async function launchSafari() {
  if (process.platform !== "darwin") throw new Error("Safari requires macOS")
  // Safari accepts only one active session. Never adopt, interrupt or
  // reconfigure a driver's existing session, even for another project.
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("Cannot determine the SafariDriver user")
  const existing = Bun.spawnSync(["/usr/bin/pgrep", "-U", String(uid), "-x", "safaridriver"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: 2000,
  })
  if (existing.exitCode !== 1) throw new Error("Cannot confirm SafariDriver is available")
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 404 }),
  })
  const port = server.port
  await server.stop(true)
  if (!port) throw new Error("Could not reserve a port for SafariDriver")
  const child = Bun.spawn(["/usr/bin/safaridriver", "--port", String(port)], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  })
  return connectDriver(child, port)
}
