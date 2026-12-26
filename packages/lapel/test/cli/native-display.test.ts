import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { openDisplay, shortcutKeys } from "../../src/cli/native-display.ts"

test("Linux shortcuts translate registered accelerators and reject arbitrary input", () => {
  expect(shortcutKeys("copy", "Ctrl+Shift+Y")).toBe("ctrl+shift+y")
  expect(shortcutKeys("next", "Alt+PageDown")).toBe("alt+Page_Down")
  expect(shortcutKeys("view", "Ctrl+Comma")).toBe("ctrl+comma")
  for (const value of ["", "Return", "--window", "Ctrl+Alt+X", "Ctrl+Y Return", "MediaPlayPause"]) {
    expect(() => shortcutKeys("copy", value)).toThrow("Unsupported Linux shortcut")
  }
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
