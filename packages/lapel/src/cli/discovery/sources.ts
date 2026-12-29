import { existsSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { Schema, SchemaAST } from "effect"
import { Rpc } from "effect/rpc"
import { resolveThroughParent } from "../../build/paths.ts"
import { isStorageArea } from "../../chrome/storage-area.ts"
import { declarations, type Plan } from "../../plan.ts"
import { isPageCommand } from "../check.ts"
import { workspace } from "../workspace.ts"

export const storageOperation =
  /^(?:(?:Sync)?Storage|StorageRecord|StorageCollection)\/[^/]+\/(?:read|write|remove|entries|changes)$/

export function localPath(root: string, path: string) {
  const file = path.startsWith("file:") ? fileURLToPath(path) : resolve(root, path)
  const canonical = existsSync(file) ? realpathSync(file) : resolveThroughParent(file)
  const name = relative(root, canonical).split(sep).join("/")
  return isAbsolute(name) ? undefined : name
}

interface Location {
  readonly file: string
  readonly name: string
  readonly soleExport: boolean
}

// Match actual declaration objects, never similarly named identifiers or text in a comment.
// An aliased or private declaration may have no unique named export. Leave that fact unknown.
function projectExports(root: string) {
  const locations = new Map<unknown, Location | undefined>()
  const members = workspace(root)
  for (const path of Object.keys(require.cache)) {
    if (path.includes(`${sep}node_modules${sep}`)) continue
    if (!path.startsWith(root + sep) && !members?.member(path)) continue
    const file = relative(root, path).split(sep).join("/")
    if (!/\.[cm]?[tj]sx?$/.test(file)) continue
    const exports = require.cache[path]?.exports
    if (!exports || typeof exports !== "object") continue
    const soleExport = Object.keys(exports).length === 1
    for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(exports))) {
      if (!value || (typeof value !== "object" && typeof value !== "function")) continue
      if (!/^[A-Za-z_$][\w$]*$/.test(name) || name === "default") continue
      locations.set(value, locations.has(value) ? undefined : { file, name, soleExport })
    }
  }
  return locations
}

export function sources(plan: Plan, entry: string) {
  const root = realpathSync(dirname(resolve(entry)))
  const locations = projectExports(root)
  const owners = declarations.get(plan)
  const hosts = plan.worker ? [plan.worker, ...plan.scripts] : plan.scripts
  const entries = new Map(
    hosts.flatMap((host) => {
      const entryFile = localPath(root, host.entry)
      const methods = (host.entries ?? []).map((entry) => ({
        entry,
        run: locations.get(owners?.get(`Handler/${entry.id}`)),
      }))
      // A binding can close over a sibling handler just like an inline run
      // or authorization policy. The plan includes nested bindings too.
      function separateBinding(id: string) {
        if (!id.startsWith("Binding/") && !id.startsWith("ContentUI/")) return true
        const binding = locations.get(owners?.get(id))
        return binding !== undefined && binding.file !== entryFile
      }
      const separate = methods.every(
        ({ entry, run }) =>
          run &&
          run.file !== entryFile &&
          !owners?.has(`Authorize/${entry.id}`) &&
          entry.bindings.every(separateBinding),
      )
      return methods.map(({ entry, run }) => {
        const handler = run && {
          file: run.file,
          name: run.name,
          isolated: separate && run.soleExport,
        }
        return [entry.id, { host, entry, handler }] as const
      })
    }),
  )

  function schemaName(schema: unknown) {
    if (!Schema.isSchema(schema)) return
    const identifier = locations.get(schema)?.name ?? SchemaAST.resolveIdentifier(schema.ast)
    return identifier && /^[A-Za-z_$][\w$]*$/.test(identifier) ? identifier : schema.ast._tag
  }

  function metadata(key: string, type: string) {
    const id = type === "Action.Contract" ? key.slice("Contract/".length) : key
    const owner = owners?.get(id)
    const operation = entries.get(id)
    const script = plan.scripts.find(
      (script) => script.id === id || script.actions.some((a) => a.id === id),
    )
    const action = script?.actions.find((a) => a.id === id)
    const { popup, newTab, worker } = plan
    const compute = plan.compute?.find((item) => item.id === id || item.actions.includes(id))
    const command = isPageCommand(type) && owner && "commands" in owner ? owner.commands : undefined
    const storage = storageOperation.test(id)
      ? owners?.get(id.slice(0, id.lastIndexOf("/")))
      : undefined
    const host = operation?.host ?? (action && script) ?? compute
    const resource = host ? owners?.get(host.id) : (command ?? storage ?? owner)
    const stored =
      /^Storage(?:Record|Collection)\//.test(id) &&
      resource &&
      typeof resource === "object" &&
      "area" in resource &&
      isStorageArea(resource.area)
        ? {
            area: resource.area,
            ...("keys" in resource && Array.isArray(resource.keys) && { keys: resource.keys }),
            ...("prefix" in resource &&
              typeof resource.prefix === "string" && { prefix: resource.prefix }),
          }
        : undefined
    const definition = locations.get(resource)?.file
    const page =
      type === "Chrome.NewTabCommand" || newTab?.id === id
        ? newTab
        : popup?.id === id || command
          ? popup
          : undefined
    const entryPlan = operation?.entry ?? page?.commands?.find((item) => item.id === id)
    const module = host ?? script ?? page ?? (worker?.id === id ? worker : undefined)
    const activation = script?.id === id ? script.activation : undefined
    const activationEntry = activation && localPath(root, activation.entry)
    const menu = type === "Browser.ContextMenu" && plan.menus.find(({ name }) => name === id)
    const implementation = module && localPath(root, module.entry)
    const rpc =
      (action || compute || operation?.entry.kind === "action") && owner && "rpc" in owner
        ? owner.rpc
        : undefined
    return {
      ...(definition && { definition }),
      ...(implementation && { implementation }),
      ...(operation && { owner: operation.host.id }),
      ...(operation?.entry.from && { from: operation.entry.from }),
      ...(operation?.entry.source && { source: operation.entry.source }),
      ...(operation?.handler && { handler: operation.handler }),
      ...stored,
      ...(menu && menu.frame && { frame: menu.frame }),
      ...(script?.automatic && { automatic: script.automatic }),
      ...(activation &&
        activationEntry && { activation: { entry: activationEntry, load: activation.load } }),
      ...(entryPlan?.role && { role: entryPlan.role }),
      ...(page?.id === id && page.mount && { mount: true as const }),
      ...(action && { remote: action.remote }),
      ...(Rpc.isRpc(rpc)
        ? {
            payload: schemaName(rpc.payloadSchema),
            success: schemaName(rpc.successSchema),
            error: schemaName(rpc.errorSchema),
          }
        : {}),
    }
  }
  return { root, metadata, entries, owners, locations }
}
