import type { Host as BindingHost } from "./binding.ts"
import type { Target, TargetName } from "./target.ts"

const permissions = {
  activeTab: "activeTab",
  scripting: "scripting",
  storage: "storage",
  clipboardWrite: "clipboardWrite",
  contextMenus: "contextMenus",
} as const
export type Permission = keyof typeof permissions

// Explicit Chrome worker grants are separate from the permissions that
// shared bindings can charge through permissionAccess.
const workerPermissions = [
  "activeTab",
  "contextMenus",
  "debugger",
  "scripting",
  "storage",
  "unlimitedStorage",
  "webNavigation",
] as const
export type WorkerPermission = (typeof workerPermissions)[number]

export function isWorkerPermission(name: unknown): name is WorkerPermission {
  return workerPermissions.some((permission) => permission === name)
}

export const Capability = Object.freeze({
  ...permissions,
  openShortcuts: "openShortcuts",
  chromeosShortcut: "chromeosShortcut",
  serviceWorker: "serviceWorker",
  eventPage: "eventPage",
  computeWorker: "computeWorker",
} as const)

export type Capability = keyof typeof Capability

// A permission requirement maps to the name for the namespace used by the
// target runtime. Other capabilities never appear in manifest.permissions.
type Support = {
  readonly [K in Capability]: K extends Permission ? Permission | "menus" | false : boolean
}
const support = {
  chrome: {
    ...permissions,
    openShortcuts: true,
    chromeosShortcut: true,
    serviceWorker: true,
    eventPage: false,
    computeWorker: true,
  },
  firefox: {
    ...permissions,
    contextMenus: "menus",
    openShortcuts: true,
    chromeosShortcut: false,
    serviceWorker: false,
    eventPage: true,
    computeWorker: true,
  },
  safari: {
    ...permissions,
    openShortcuts: false,
    chromeosShortcut: false,
    serviceWorker: false,
    eventPage: true,
    // Unverified in an installed Safari extension.
    computeWorker: false,
  },
} satisfies Record<TargetName, Support>

export function isCapability(name: unknown): name is Capability {
  return typeof name === "string" && Object.hasOwn(Capability, name)
}

type Host = BindingHost | "worker"

// These are the hosts where Lapel implements the operation that incurs the
// requirement. A content script cannot acquire injection rights for itself.
const hosts: Record<Permission, readonly Host[]> = {
  activeTab: ["popup", "worker"],
  scripting: ["popup", "worker"],
  contextMenus: ["worker"],
  storage: ["content", "popup", "newtab", "worker"],
  clipboardWrite: ["content", "popup", "newtab"],
}

function isPermission(capability: Capability): capability is Permission {
  return Object.hasOwn(permissions, capability)
}

export function supports(
  target: Pick<Target, "name">,
  capability: Capability,
  host?: Host,
): boolean {
  if (!isCapability(capability) || !support[target.name]?.[capability]) return false
  if (!host) return true
  if (capability === "openShortcuts" || capability === "computeWorker")
    return host === "popup" || host === "newtab"
  return !isPermission(capability) || hosts[capability].includes(host)
}

// Safari propagates gestures to content scripts, but the manifest permission
// grants clipboard access only to extension pages.
export function permissionAccess(target: Target, permission: Permission, host: Host) {
  if (!isPermission(permission) || !supports(target, permission, host)) return
  if (target.name === "safari" && host === "content" && permission === "clipboardWrite")
    return "userGesture"
  return "permission"
}

export function permissionFor(
  target: Target,
  requirement: string,
  grants?: Readonly<Record<string, string>>,
) {
  if (
    target.name === "chrome" &&
    grants &&
    Object.hasOwn(grants, requirement) &&
    isWorkerPermission(requirement)
  )
    return requirement
  if (!isCapability(requirement)) return
  const name = support[target.name]?.[requirement]
  if (typeof name === "string") return name
}
