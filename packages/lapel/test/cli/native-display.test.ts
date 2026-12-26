import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chromeShortcut, menuKeys } from "../../src/cli/chrome-native.ts"
import { openDisplay, readDisplay, shortcutKeys } from "../../src/cli/native-display.ts"

test("Linux shortcuts translate registered accelerators and reject arbitrary input", () => {
  expect(shortcutKeys("copy", "Ctrl+Shift+Y")).toBe("ctrl+shift+y")
  expect(shortcutKeys("next", "Alt+PageDown")).toBe("alt+Page_Down")
  expect(shortcutKeys("view", "Ctrl+Comma")).toBe("ctrl+comma")
  for (const value of ["", "Return", "--window", "Ctrl+Alt+X", "Ctrl+Y Return", "MediaPlayPause"]) {
    expect(() => shortcutKeys("copy", value)).toThrow("Unsupported Linux shortcut")
  }
})

test("Firefox supports function keys and modifier combinations independently of Chrome", () => {
  for (const alias of ["Command", "MacCtrl"]) {
    const binding = `${alias}+Shift+U`
    expect(shortcutKeys("capture", binding, "firefox")).toBe("ctrl+shift+u")
    expect(() => shortcutKeys("capture", binding, "chrome")).toThrow("Unsupported Linux shortcut")
  }
  expect(shortcutKeys("help", "F1", "firefox")).toBe("F1")
  expect(shortcutKeys("refresh", "Shift+F5", "firefox")).toBe("shift+F5")
  expect(shortcutKeys("mark", "Ctrl+Alt+K", "firefox", "Alt+Ctrl+K")).toBe("ctrl+alt+k")
  expect(() => shortcutKeys("mark", "Ctrl+Alt+K", "firefox", "Ctrl+Shift+K")).toThrow(
    "Firefox shortcut unavailable",
  )
  for (const keys of ["F13", "Shift+K", "Ctrl+Ctrl+F1", "--window", "MediaPlayPause"]) {
    expect(() => shortcutKeys("mark", keys, "firefox")).toThrow("Unsupported Linux shortcut")
  }
})

test("Chrome display labels match manifest keys and modifier order", () => {
  for (const [label, key, symbol] of [
    ["Page Up", "PageUp", "Page_Up"],
    ["Page Down", "PageDown", "Page_Down"],
    ["Ins", "Insert", "Insert"],
    ["Del", "Delete", "Delete"],
    ["Left Arrow", "Left", "Left"],
    ["Right Arrow", "Right", "Right"],
    ["Up Arrow", "Up", "Up"],
    ["Down Arrow", "Down", "Down"],
  ] as const) {
    expect(chromeShortcut("move", `Alt+Shift+${label}`, `Shift+Alt+${key}`)).toBe(
      `alt+shift+${symbol}`,
    )
  }
  expect(chromeShortcut("next", "Alt+Page Down")).toBe("alt+Page_Down")
  expect(() => chromeShortcut("next", "Alt+Page Down", "Alt+PageUp")).toThrow(
    "Shortcut unavailable",
  )
  expect(() => chromeShortcut("next", "Alt+Page Down", "Ctrl+PageDown")).toThrow(
    "Shortcut unavailable",
  )
})

test("Chrome counts page-only items ahead of frame items in the native submenu", () => {
  const page = { name: "a", contexts: ["page"] }
  const frame = { name: "b", contexts: ["frame"] }
  const mixed = { name: "c", contexts: ["page", "frame"] }
  const selection = { name: "d", contexts: ["selection"] }
  const menus = [page, frame, mixed, selection]
  const start = ["End", "Up", "Up", "Up", "Up"]
  expect(menuKeys([page, frame], "b", "frame", true)).toEqual([
    ...start,
    "Right",
    "Home",
    "Down",
    "Return",
  ])
  expect(menuKeys(menus, "c", "frame", true)).toEqual([
    ...start,
    "Right",
    "Home",
    "Down",
    "Down",
    "Return",
  ])
  expect(menuKeys([frame], "b", "frame", true)).toEqual([...start, "Return"])
  expect(menuKeys([page, frame], "a", "page", false)).toEqual(["End", "Up", "Up", "Return"])
  expect(menuKeys([page, frame, selection], "d", "selection", true)).toEqual([
    "End",
    "Up",
    "Right",
    "Home",
    "Down",
    "Return",
  ])
  expect(menuKeys(menus, "d", "selection", false)).toEqual(["End", "Up", "Return"])
  expect(() => menuKeys(menus, "a", "frame", true)).toThrow("Menu unavailable")
  expect(() => menuKeys(menus, "b", "frame", false)).toThrow("Wrong frame")
})

test("Xvfb display readiness waits for a split newline and rejects incomplete output", async () => {
  const output = (...chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        controller.close()
      },
    })
  expect(await readDisplay(output("1", "23", "\n"))).toBe(":123")
  await expect(readDisplay(output("123"))).rejects.toThrow("private Xvfb")
  await expect(readDisplay(output("abc\n"))).rejects.toThrow("private Xvfb")
})

const installed =
  process.platform === "linux" && ["Xvfb", "xdotool", "xclip"].every((tool) => Bun.which(tool))

test.skipIf(!installed)(
  "private displays reject foreign cookies and isolate clipboard ownership",
  async () => {
    await using first = await openDisplay()
    await using second = await openDisplay()
    expect(first.env.DISPLAY).not.toBe(second.env.DISPLAY)
    expect(first.env.WAYLAND_DISPLAY).toBeUndefined()
    expect(first.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined()
    expect(Object.isFrozen(first.env)).toBe(true)
    await first.clear()
    const text = "Private α\n"
    const writer = Bun.spawn(["xclip", "-in", "-selection", "clipboard"], {
      env: second.env,
      stdin: Buffer.from(text),
      stdout: "ignore",
      stderr: "ignore",
    })
    expect(await writer.exited).toBe(0)
    expect(await first.clipboard()).toBe("")
    expect(await second.clipboard()).toBe(text)

    const foreign = Bun.spawn(["xclip", "-out", "-selection", "clipboard"], {
      env: { ...second.env, XAUTHORITY: first.env.XAUTHORITY },
      stdout: "ignore",
      stderr: "ignore",
    })
    expect(await foreign.exited).not.toBe(0)
    await first[Symbol.asyncDispose]()
    expect(existsSync(String(first.env.XAUTHORITY))).toBe(false)
    await expect(first.keys("Return")).rejects.toThrow("closed")
    await expect(first.clear()).rejects.toThrow("closed")
    await expect(first.clipboard()).rejects.toThrow("closed")
    expect(await second.clipboard()).toBe(text)
    await second.clear()
    expect(await second.clipboard()).toBe("")
  },
)
