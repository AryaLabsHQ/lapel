import { realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { Schema, SchemaAST } from "effect"
import { Rpc } from "effect/rpc"
import * as Planner from "../../plan.ts"

export function localPath(root: string, path: string) {
  const file = path.startsWith("file:") ? fileURLToPath(path) : resolve(root, path)
  const name = relative(root, file).split(sep).join("/")
  return isAbsolute(name) ? undefined : name
}

interface Location {
  readonly file: string
  readonly name: string
}

// Match actual declaration objects, never similarly named identifiers or text in a comment.
// An aliased or private declaration may have no unique named export. Leave that fact unknown.
function projectExports(root: string) {
  const locations = new Map<unknown, Location | undefined>()
  for (const path of Object.keys(require.cache)) {
    if (!path.startsWith(root + sep) || path.includes(`${sep}node_modules${sep}`)) continue
    const file = localPath(root, path)
    if (!file || !/\.[cm]?[tj]sx?$/.test(file)) continue
    const exports = require.cache[path]?.exports
    if (!exports || typeof exports !== "object") continue
    for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(exports))) {
      if (!value || (typeof value !== "object" && typeof value !== "function")) continue
      if (!/^[A-Za-z_$][\w$]*$/.test(name) || name === "default") continue
      locations.set(value, locations.has(value) ? undefined : { file, name })
    }
  }
  return locations
}

export function sources(plan: Planner.Plan, entry: string) {
  const root = realpathSync(dirname(resolve(entry)))
  const locations = projectExports(root)
  // TODO integration: direct import from plan once the authoring milestone lands.
  const declarations: ReadonlyMap<string, object> | undefined =
    "declarations" in Planner && Planner.declarations instanceof WeakMap
      ? Planner.declarations.get(plan)
      : undefined

  function schemaName(schema: unknown) {
    if (!Schema.isSchema(schema)) return
    const identifier = locations.get(schema)?.name ?? SchemaAST.resolveIdentifier(schema.ast)
    return identifier && /^[A-Za-z_$][\w$]*$/.test(identifier) ? identifier : schema.ast._tag
  }

  function metadata(key: string, type: string) {
    const id = type === "Action.Contract" ? key.slice("Contract/".length) : key
    const owner = declarations?.get(id)
    const script = plan.scripts.find(
      (script) => script.id === id || script.actions.some((a) => a.id === id),
    )
    const action = script?.actions.find((a) => a.id === id)
    const popup = plan.popup
    const command =
      type === "Chrome.PopupCommand" && owner && "commands" in owner ? owner.commands : undefined
    const storage = /^Storage\/[^/]+\/(?:read|write)$/.test(id)
      ? declarations?.get(id.slice(0, id.lastIndexOf("/")))
      : undefined
    const resource = script && action ? declarations?.get(script.id) : (command ?? storage ?? owner)
    const definition = locations.get(resource)?.file
    const implementation = script
      ? localPath(root, script.entry)
      : popup && (id === popup.id || command)
        ? localPath(root, popup.entry)
        : undefined
    const rpc = action && owner && "rpc" in owner ? owner.rpc : undefined
    return {
      ...(definition && { definition }),
      ...(implementation && { implementation }),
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
  return { root, metadata }
}
