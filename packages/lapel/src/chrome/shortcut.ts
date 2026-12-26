import type { CommandProps } from "./manifest.ts"

const normal =
  /^([A-Z0-9]|Comma|Period|Home|End|PageUp|PageDown|Space|Insert|Delete|Up|Down|Left|Right)$/
const media = /^Media(NextTrack|PlayPause|PrevTrack|Stop)$/

/** Return one concrete diagnostic before Chrome rejects the entire manifest. */
export function shortcutProblem(shortcut: NonNullable<CommandProps["shortcut"]>) {
  if (!shortcut.default) return "Missing default shortcut"
  for (const [platform, value] of Object.entries(shortcut)) {
    if (!["default", "windows", "mac", "chromeos", "linux"].includes(platform)) {
      return `Unknown shortcut platform ${platform}`
    }
    if (media.test(value)) continue
    const parts = value.split("+")
    const key = parts.pop()
    const modifiers = parts.map((m) => {
      if (platform === "mac") {
        if (m === "Command") return "Ctrl"
        if (m === "Option") return "Alt"
      }
      return m
    })
    const allowed = ["Ctrl", "Alt", "Shift"]
    if (platform === "mac") allowed.push("MacCtrl")
    if (platform === "chromeos") allowed.push("Search")
    if (
      !key ||
      !normal.test(key) ||
      !modifiers.every((m) => allowed.includes(m)) ||
      new Set(modifiers).size !== modifiers.length ||
      !modifiers.some((m) => m === "Ctrl" || m === "Alt" || m === "MacCtrl") ||
      (modifiers.includes("Ctrl") && modifiers.includes("Alt"))
    ) {
      return `Invalid ${platform} shortcut "${value}"`
    }
  }
}
