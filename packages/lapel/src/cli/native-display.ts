import { randomBytes } from "node:crypto"
import { mkdtempDisposable, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { shortcutProblem } from "../shortcut.ts"
import type { TargetName } from "../target.ts"

const keyNames = new Map([
  ["Ctrl", "ctrl"],
  // Firefox preserves these names in commands.getAll() on Linux, but both
  // use the physical Control key. Chrome rejects them during validation.
  ["Command", "ctrl"],
  ["MacCtrl", "ctrl"],
  ["Alt", "alt"],
  ["Shift", "shift"],
  ["Comma", "comma"],
  ["Period", "period"],
  ["PageUp", "Page_Up"],
  ["PageDown", "Page_Down"],
  ["Space", "space"],
])

function ordered(keys: string) {
  const parts = keys.split("+")
  const key = parts.pop()
  return [...parts.sort(), key].join("+")
}

export function shortcutKeys(
  id: string,
  keys: string,
  target: TargetName = "chrome",
  expected?: string,
) {
  if (expected !== undefined && ordered(keys) !== ordered(expected))
    throw new Error(target === "firefox" ? "Firefox shortcut unavailable" : "Shortcut unavailable")
  if (shortcutProblem({ default: keys }, target) || keys.startsWith("Media")) {
    throw new Error(`Unsupported Linux shortcut for ${id}`)
  }
  return keys
    .split("+")
    .map((key) => keyNames.get(key) ?? (key.length === 1 ? key.toLowerCase() : key))
    .join("+")
}

export interface Display extends AsyncDisposable {
  readonly env: Record<string, string>
  keys(...sequence: string[]): Promise<void>
  click(x: number, y: number, button: 1 | 3): Promise<void>
  clear(): Promise<void>
  clipboard(): Promise<string>
}

// Xvfb chooses the display atomically with -displayfd. A FamilyWild record with
// empty address and display scopes the cookie to this private authority file.
async function authority(path: string) {
  const name = Buffer.from("MIT-MAGIC-COOKIE-1")
  const cookie = randomBytes(16)
  await writeFile(
    path,
    Buffer.concat([
      Buffer.from([255, 255, 0, 0, 0, 0, 0, name.length]),
      name,
      Buffer.from([0, cookie.length]),
      cookie,
    ]),
    { mode: 0o600 },
  )
}

// Xvfb can write the display number and its newline separately.
export async function readDisplay(stdout: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let display = ""
  for await (const chunk of stdout) {
    display += decoder.decode(chunk)
    if (display.includes("\n")) break
  }
  if (!/^\d+\n$/.test(display)) throw new Error("Failed to start the private Xvfb display")
  return `:${display.trim()}`
}

async function ready(server: Bun.ReadableSubprocess) {
  const timer = setTimeout(() => server.kill(), 5000)
  try {
    return await readDisplay(server.stdout)
  } finally {
    clearTimeout(timer)
  }
}

export async function openDisplay(): Promise<Display> {
  if (
    process.platform !== "linux" ||
    !Bun.which("Xvfb") ||
    !Bun.which("xdotool") ||
    !Bun.which("xclip")
  ) {
    throw new Error("Native browser checks require Linux with Xvfb, xdotool and xclip")
  }

  const home = await mkdtempDisposable(join(tmpdir(), "lapel-display-"))
  const auth = join(home.path, "Xauthority")
  const resources = new AsyncDisposableStack()
  resources.use(home)
  try {
    await authority(auth)
    const server = resources.use(
      Bun.spawn(
        [
          "Xvfb",
          "-displayfd",
          "1",
          "-screen",
          "0",
          "1280x1024x24",
          "-nolisten",
          "tcp",
          "-noreset",
          "-auth",
          auth,
        ],
        { stdout: "pipe", stderr: "pipe" },
      ),
    )
    // Never inherit a desktop display, clipboard, session bus or Wayland socket.
    const env = Object.freeze({
      DISPLAY: await ready(server),
      XAUTHORITY: auth,
      HOME: home.path,
      XDG_RUNTIME_DIR: home.path,
      XDG_SESSION_TYPE: "x11",
      GDK_BACKEND: "x11",
      MOZ_ENABLE_WAYLAND: "0",
      LANG: "C.UTF-8",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    })
    const socket = `/tmp/.X11-unix/X${env.DISPLAY.slice(1)}`
    const { ino } = await stat(socket)
    async function run(...cmd: string[]) {
      if (
        resources.disposed ||
        server.exitCode !== null ||
        server.signalCode !== null ||
        (await stat(socket)).ino !== ino
      ) {
        throw new Error("Native display is closed")
      }
      const child = Bun.spawn(cmd, {
        env,
        stdin: "ignore",
        // xclip forks a clipboard owner until the next write or display shutdown.
        stdout: cmd.includes("-in") ? "ignore" : "pipe",
        stderr: "ignore",
        timeout: 3000,
      })
      const [exitCode, output] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
      ])
      if (exitCode !== 0) throw new Error(`Failed to run ${cmd[0]} on the private display`)
      return output
    }
    return {
      env,
      async keys(...sequence) {
        if (!sequence.length || sequence.some((key) => !/^[a-z0-9_]+(\+[a-z0-9_]+)*$/i.test(key))) {
          throw new Error("Invalid native key sequence")
        }
        await run("xdotool", "key", "--delay", "45", ...sequence)
      },
      async click(x, y, button) {
        if (![x, y].every(Number.isSafeInteger) || (button !== 1 && button !== 3)) {
          throw new Error("Invalid native click")
        }
        await run("xdotool", "mousemove", String(x), String(y), "click", String(button))
      },
      async clear() {
        await run("xclip", "-selection", "clipboard", "-in")
      },
      clipboard: () => run("xclip", "-selection", "clipboard", "-out"),
      [Symbol.asyncDispose]: () => resources.disposeAsync(),
    }
  } catch (error) {
    await resources.disposeAsync()
    throw error
  }
}
