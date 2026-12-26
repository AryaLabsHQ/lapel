import { supports } from "./capability.ts"
import type { CommandProps } from "./registration.ts"
import { PlanError } from "./resource.ts"
import { isTargetName, type Target, type TargetName, targetLabels } from "./target.ts"

const normal =
  /^([A-Z0-9]|Comma|Period|Home|End|PageUp|PageDown|Space|Insert|Delete|Up|Down|Left|Right)$/
const media = /^Media(NextTrack|PlayPause|PrevTrack|Stop)$/

function validFirefoxOrSafariKey(
  key: string,
  modifiers: readonly string[],
  target: "firefox" | "safari",
) {
  const functionKey = /^F([1-9]|1[0-2])$/.test(key)
  const lowercase = target === "safari" && /^[a-z]$/.test(key)
  if (!normal.test(key) && !functionKey && !lowercase) return false
  if (!modifiers.length) return target === "firefox" && functionKey
  if (modifiers.length > 2) return false

  // Both browsers treat Ctrl and Command as the same accelerator. MacCtrl is distinct.
  const allowed = ["Ctrl", "Alt", "Command", "MacCtrl", "Shift"]
  if (!modifiers.every((modifier) => allowed.includes(modifier))) return false
  const [first, second] = modifiers.map((modifier) => (modifier === "Command" ? "Ctrl" : modifier))
  return second === undefined ? first !== "Shift" || functionKey : first !== second
}

function validChromeKey(key: string, parts: readonly string[], platform: string) {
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
  return (
    normal.test(key) &&
    modifiers.every((m) => allowed.includes(m)) &&
    new Set(modifiers).size === modifiers.length &&
    modifiers.some((m) => m === "Ctrl" || m === "Alt" || m === "MacCtrl") &&
    !(modifiers.includes("Ctrl") && modifiers.includes("Alt"))
  )
}

export function shortcutProblem(
  shortcut: NonNullable<CommandProps["shortcut"]>,
  target: TargetName,
) {
  if (!shortcut?.default) return "Missing default shortcut"
  // Safari desktop reads only the Mac suggestion, falling back to default.
  const macPlatform = shortcut.mac === undefined ? "default" : "mac"
  for (const [platform, value] of Object.entries(shortcut)) {
    if (!["default", "windows", "mac", "chromeos", "linux"].includes(platform)) {
      return `Unknown shortcut platform ${platform}`
    }
    if (typeof value !== "string") return `Invalid ${platform} shortcut`
    if (target === "safari" && platform !== macPlatform) continue
    if (target !== "safari" && media.test(value)) continue
    const parts = value.split("+")
    const key = parts.pop()
    if (
      !key ||
      !(target === "chrome"
        ? validChromeKey(key, parts, platform)
        : validFirefoxOrSafariKey(key, parts, target))
    ) {
      return `Invalid ${platform} shortcut "${value}"`
    }
  }
}

export function* shortcutFor(target: Target, name: string, props: CommandProps) {
  const { shortcut, shortcutOverrides } = props
  const invalid = (message: string, field: string) =>
    new PlanError({
      message: `${name}: ${message}`,
      details: { code: "LAPEL_MANIFEST", target: target.name, resource: name, field },
    })
  if (shortcutOverrides !== undefined) {
    if (!shortcut?.default)
      return yield* invalid("Shortcut overrides require a default shortcut", "shortcut.default")
    if (
      !shortcutOverrides ||
      typeof shortcutOverrides !== "object" ||
      Array.isArray(shortcutOverrides)
    )
      return yield* invalid("Expected a browser shortcut map", "shortcutOverrides")
    for (const [browser, override] of Object.entries(shortcutOverrides)) {
      if (!isTargetName(browser))
        return yield* invalid(`Unknown shortcut target ${browser}`, "shortcutOverrides")
      if (!override || typeof override !== "object" || Array.isArray(override))
        return yield* invalid("Expected shortcut overrides by OS", `shortcutOverrides.${browser}`)
    }
  }
  if (shortcut === undefined) return
  const keys = { ...shortcut, ...shortcutOverrides?.[target.name] }
  if (keys.chromeos !== undefined && !supports(target, "chromeosShortcut")) {
    return yield* new PlanError({
      message: `${name}: ChromeOS shortcuts cannot run on ${targetLabels[target.name]} desktop`,
      details: {
        code: "LAPEL_TARGET_UNSUPPORTED",
        target: target.name,
        resource: name,
        capability: "chromeosShortcut",
        field: "shortcut.chromeos",
      },
    })
  }
  const problem = shortcutProblem(keys, target.name)
  if (problem) return yield* invalid(problem, "shortcut")
  return keys
}
