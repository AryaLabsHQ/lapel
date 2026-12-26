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

export const Capability = Object.freeze({
  ...permissions,
  openShortcuts: "openShortcuts",
  chromeosShortcut: "chromeosShortcut",
  serviceWorker: "serviceWorker",
  eventPage: "eventPage",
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
  },
  firefox: {
    ...permissions,
    contextMenus: "menus",
    openShortcuts: true,
    chromeosShortcut: false,
    serviceWorker: false,
    eventPage: true,
  },
} satisfies Record<TargetName, Support>

export function isCapability(name: unknown): name is Capability {
  return typeof name === "string" && Object.hasOwn(Capability, name)
}

export function supports(target: Pick<Target, "name">, capability: Capability): boolean {
  return isCapability(capability) && Boolean(support[target.name]?.[capability])
}

type Host = BindingHost | "worker"

// These are the hosts where Lapel implements the operation that incurs the
// requirement. A content script cannot acquire injection rights for itself.
const hosts: Record<Permission, readonly Host[]> = {
  activeTab: ["popup", "worker"],
  scripting: ["popup", "worker"],
  contextMenus: ["worker"],
  storage: ["content", "popup"],
  clipboardWrite: ["content", "popup"],
}

export function permissionAllowed(permission: Permission, host: Host): boolean {
  return Object.hasOwn(hosts, permission) && hosts[permission].includes(host)
}

export function permissionFor(target: Target, requirement: string) {
  if (!isCapability(requirement)) return
  const name = support[target.name]?.[requirement]
  if (typeof name === "string") return name
}
