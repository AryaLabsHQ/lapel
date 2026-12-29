import { readFileSync, realpathSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import { parse } from "@babel/parser"
import type { Node, Statement } from "@babel/types"
import { serviceActions } from "../chrome/worker-actions.ts"
import type { resourceIndex } from "./discovery.ts"

type Index = ReturnType<typeof resourceIndex>["source"]
type Source = { file: string; body: readonly Statement[] }
type Site = { file: string; line?: number; name?: string }
interface ActionSource {
  binding: Site | undefined
  handler: Site | undefined
  service?: Site | undefined
  selector?: string | undefined
  persistenceSites?: readonly Site[]
}

export function safeFile(file: string | undefined) {
  return file &&
    !/[\\:\p{Control}\p{Format}]/u.test(file) &&
    file
      .split("/")
      .every((part) => part && part !== "." && part !== ".." && part !== "node_modules")
    ? file
    : undefined
}

function at(file: string, node?: Node, name?: string): Site {
  const line = node?.loc?.start.line
  return { file, ...(line && { line }), ...(name && { name }) }
}

function member(node: Node | undefined): string[] {
  if (node?.type === "Identifier") return [node.name]
  if (node?.type !== "MemberExpression" || node.computed || node.property.type !== "Identifier")
    return []
  const prefix = member(node.object)
  return prefix.length ? [...prefix, node.property.name] : []
}

function property(node: Node | undefined, name: string) {
  if (node?.type !== "ObjectExpression") return
  // A later spread or computed key can replace the method.
  for (const item of node.properties.toReversed()) {
    if (item.type === "SpreadElement" || item.computed) return
    const key = item.key
    if (
      (key.type === "Identifier" && key.name === name) ||
      (key.type === "StringLiteral" && key.value === name)
    )
      return item
  }
}

function value(node: Node | undefined, name: string) {
  const item = property(node, name)
  return item?.type === "ObjectProperty" ? item.value : item
}

function declaration(body: readonly Statement[], name: string) {
  for (const statement of body) {
    const node = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement
    if (node?.type === "VariableDeclaration" && node.kind === "const") {
      for (const d of node.declarations)
        if (d.id.type === "Identifier" && d.id.name === name) return d
    }
    if (
      (node?.type === "ClassDeclaration" || node?.type === "FunctionDeclaration") &&
      node.id?.name === name
    )
      return node
  }
}

function initial(node: Node | undefined) {
  return node?.type === "VariableDeclarator" ? (node.init ?? undefined) : node
}

function bodyOf(node: Node | undefined) {
  if (
    node?.type === "ArrowFunctionExpression" ||
    node?.type === "FunctionExpression" ||
    node?.type === "FunctionDeclaration" ||
    node?.type === "ObjectMethod"
  )
    return node.body
}

function returned(node: Node | undefined) {
  const body = bodyOf(node)
  if (body?.type !== "BlockStatement") return body
  const last = body.body.at(-1)
  if (last?.type === "ReturnStatement" && last.argument) return last.argument
}

function entryOptions(source: Source | undefined) {
  const entry = source?.body.find((s) => s.type === "ExportDefaultDeclaration")?.declaration
  if (entry?.type === "CallExpression" && member(entry.callee).at(-1) === "implement")
    return entry.arguments[0]
}

function walk(node: Node, visit: (node: Node) => void) {
  visit(node)
  for (const child of Object.values(node)) {
    for (const item of Array.isArray(child) ? child : [child])
      if (item && typeof item === "object" && typeof item.type === "string") walk(item, visit)
  }
}

function selector(node: Node | undefined, invoke: boolean) {
  if (node?.type !== "ArrowFunctionExpression" && node?.type !== "FunctionExpression") return
  if (node.body.type === "BlockStatement" && node.body.body.length !== 1) return
  const body = returned(node)
  const [param] = node.params
  const [root, ...path] = member(invoke && body?.type === "CallExpression" ? body.callee : body)
  if (!root) return
  if (param?.type === "Identifier" && param.name === root && path.length) return path
  if (param?.type === "ObjectPattern") {
    for (const prop of param.properties)
      if (
        prop.type === "ObjectProperty" &&
        !prop.computed &&
        prop.key.type === "Identifier" &&
        prop.value.type === "Identifier" &&
        prop.value.name === root
      )
        return [prop.key.name, ...path]
  }
}

// Read only canonical modules that planning loaded in this project. A parser
// failure or an unsupported indirection leaves the source location unknown.
export function explainSources({ root, owners, locations }: Index) {
  const files = new Map<string, Source | undefined>()
  function read(file: string | undefined) {
    if (!file || !safeFile(file)) return
    if (files.has(file)) return files.get(file)
    const path = resolve(root, file)
    files.set(file, undefined)
    try {
      if (!Object.hasOwn(require.cache, path) || realpathSync(path) !== path) return
      const { program } = parse(readFileSync(path, "utf8"), {
        sourceType: "unambiguous",
        attachComment: false,
        plugins: /x$/.test(file) ? ["typescript", "jsx"] : ["typescript"],
      })
      const source = { file, body: program.body }
      files.set(file, source)
      return source
    } catch {
      return
    }
  }

  function lookup(source: Source, path: string[]) {
    const [base, property] = path
    if (!base || path.length > 2) return
    if (!property) {
      const node = declaration(source.body, base)
      if (node) return { source, name: base, node }
    }
    for (const stmt of source.body) {
      if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue
      const spec = stmt.specifiers.find((s) => s.local.name === base)
      if (!spec) continue
      const name =
        spec.type === "ImportNamespaceSpecifier"
          ? property
          : !property && spec.type === "ImportSpecifier" && spec.imported.type === "Identifier"
            ? spec.imported.name
            : undefined
      if (!name || !stmt.source.value.startsWith(".")) return
      let imported: Source | undefined
      try {
        const path = Bun.resolveSync(stmt.source.value, dirname(resolve(root, source.file)))
        imported = read(relative(root, path).split(sep).join("/"))
      } catch {
        return
      }
      if (!imported) return
      const node = declaration(imported.body, name)
      if (node) return { source: imported, name, node }
    }
  }

  function exported(object: unknown) {
    const ref = locations.get(object)
    if (!ref || !safeFile(ref.file)) return
    const source = read(ref.file)
    return at(ref.file, source && declaration(source.body, ref.name), ref.name)
  }

  function panel(
    commands: object,
    name: string,
    file: string | undefined,
    {
      query,
      subscription,
      service,
    }: { readonly query?: object; readonly subscription?: true; readonly service?: true },
  ) {
    const table = exported(commands)
    const source = read(table?.file)
    const call = source && table?.name && initial(declaration(source.body, table.name))
    const spec =
      call && call.type === "CallExpression"
        ? property(
            subscription || service
              ? value(call.arguments[2], subscription ? "subscriptions" : "services")
              : call.arguments[1],
            name,
          )
        : undefined
    const definition = query
      ? exported(query)
      : spec && source
        ? at(source.file, spec, name)
        : table
    const handlers: Site[] = []
    const entry = read(file)
    if (entry && table && !query && !service) {
      const component = value(entryOptions(entry), "component")
      const ref = lookup(entry, member(component))
      const view = ref ? initial(ref.node) : component
      const module = ref?.source ?? entry
      if (view)
        walk(view, (node) => {
          // A component dispatches a command with make and lists a subscription by name.
          let path: string[]
          if (subscription) path = member(node)
          else if (node.type === "CallExpression") {
            path = member(node.callee)
            if (path.pop() !== "make") return
          } else return
          if (path.pop() !== name) return
          const command = lookup(module, path)
          if (command?.source.file === table.file && command.name === table.name)
            handlers.push(at(module.file, node, name))
        })
    }
    return { definition, handlers }
  }

  // A selected method may use a storage service acquired by its factory.
  // Report only the helper declaration, never a claim that a write occurred.
  function persistenceSites(source: Source, body: Node | undefined, method: Node) {
    const modules = new Set([source])
    if (body?.type === "BlockStatement") {
      walk(method, (node) => {
        if (node.type !== "MemberExpression" || node.object.type !== "Identifier") return
        const init = initial(declaration(body.body, node.object.name))
        if (init?.type !== "YieldExpression" || !init.delegate || !init.argument) return
        const service = lookup(source, member(init.argument))
        if (service) modules.add(service.source)
      })
    }
    const sites: Site[] = []
    for (const module of modules) {
      const namespaces = new Set<string>()
      for (const stmt of module.body) {
        if (
          stmt.type !== "ImportDeclaration" ||
          !/^@lapeljs\/core\/(browser|chrome)$/.test(stmt.source.value)
        )
          continue
        for (const spec of stmt.specifiers) {
          if (spec.type === "ImportNamespaceSpecifier") namespaces.add(`${spec.local.name}.Storage`)
          if (
            spec.type === "ImportSpecifier" &&
            spec.imported.type === "Identifier" &&
            spec.imported.name === "Storage"
          )
            namespaces.add(spec.local.name)
        }
      }
      if (!namespaces.size) continue
      for (const stmt of module.body)
        walk(stmt, (node) => {
          if (node.type !== "CallExpression") return
          const path = member(node.callee)
          if (path.pop() === "persistent" && namespaces.has(path.join(".")))
            sites.push(at(module.file, node, "Storage.persistent"))
        })
    }
    return sites
  }

  function implementation(
    source: Source,
    expression: Node | undefined,
    path: string[],
    depth = 0,
  ): { handler: Site; persistenceSites: Site[] } | undefined {
    if (!expression || depth > 12) return
    if (expression.type === "YieldExpression" && expression.delegate && expression.argument)
      return implementation(source, expression.argument, path, depth + 1)
    if (expression.type === "CallExpression") {
      const callee = member(expression.callee)
      if (callee.at(-1) === "of")
        return implementation(source, expression.arguments[0], path, depth + 1)
      const factory = lookup(source, callee)
      if (factory) return implementation(factory.source, initial(factory.node), path, depth + 1)
      if (
        (expression.callee.type === "CallExpression" &&
          member(expression.callee.callee).at(-1) === "fn") ||
        callee.join(".") === "Effect.gen"
      )
        return implementation(source, expression.arguments[0], path, depth + 1)
      return
    }
    const body = bodyOf(expression)
    let result = body ? returned(expression) : expression
    if (result?.type === "CallExpression" && member(result.callee).at(-1) === "of")
      result = result.arguments[0]
    const [key, ...rest] = path
    if (!key) return
    const item = property(result, key)
    if (!item) return
    const child = value(result, key)
    if (child?.type === "Identifier") {
      const local = body?.type === "BlockStatement" && declaration(body.body, child.name)
      const ref = local ? { source, node: local } : lookup(source, [child.name])
      if (!ref) return
      const init = initial(ref.node)
      if (rest.length) return implementation(ref.source, init, rest, depth + 1)
      if (
        !bodyOf(init) &&
        !(
          init?.type === "CallExpression" &&
          init.callee.type === "CallExpression" &&
          member(init.callee.callee).join(".") === "Effect.fn"
        )
      )
        return
      return {
        handler: at(ref.source.file, ref.node, child.name),
        persistenceSites: persistenceSites(ref.source, local ? body : undefined, ref.node),
      }
    }
    if (rest.length) return implementation(source, child, rest, depth + 1)
    if (bodyOf(child))
      return {
        handler: at(source.file, item, key),
        persistenceSites: persistenceSites(source, body, item),
      }
  }

  function actionSource(id: string, file: string | undefined, page: boolean): ActionSource {
    const run = owners?.get(`Handler/${id}`)
    const action = run && serviceActions.get(run)
    const source = read(file)
    const name = id.slice(id.lastIndexOf("/") + 1)
    const options = entryOptions(source)
    const binding = value(page ? options : value(options, "actions"), name)
    // A compute worker lists each handler as a function.
    const inline = value(binding, "run") ?? (bodyOf(binding) ? binding : undefined)
    const site = binding && source ? at(source.file, binding, name) : undefined
    const handler = exported(run)
    const body = returned(inline)
    const use =
      body?.type === "CallExpression" && member(body.callee).at(-1) === "use" ? body : undefined
    if (!source || (!action && !use))
      return {
        binding: site,
        handler: handler ?? (source && bodyOf(inline) ? at(source.file, inline, name) : undefined),
      }
    const args = action && binding?.type === "CallExpression" ? binding.arguments : undefined
    const select = args?.[1] ?? use?.arguments[0]
    const reference = lookup(source, member(select))
    const selection = selector(reference ? initial(reference.node) : select, !!use)
    const symbol = use ? member(use.callee).slice(0, -1) : member(args?.[0])
    const ref = lookup(source, symbol)
    const service =
      (action && exported(action.service)) ?? (ref && at(ref.source.file, ref.node, ref.name))
    const result = { binding: site, service, selector: selection?.join("."), handler }
    if (
      !selection ||
      !service ||
      !ref ||
      service.file !== ref.source.file ||
      service.name !== ref.name
    )
      return result
    const layer = value(options, "layer")
    let provider: Node | undefined = returned(layer) ?? layer
    let module = source
    const factory = lookup(
      source,
      member(provider?.type === "CallExpression" ? provider.callee : provider),
    )
    if (factory) {
      module = factory.source
      const init = initial(factory.node)
      provider = returned(init) ?? init
    }
    if (
      provider?.type === "CallExpression" &&
      provider.callee.type === "MemberExpression" &&
      member(provider.callee.property)[0] === "pipe"
    )
      provider = provider.callee.object
    if (
      provider?.type !== "CallExpression" ||
      !["Layer.effect", "Layer.succeed"].includes(member(provider.callee).join("."))
    )
      return result
    const applied = lookup(module, member(provider.arguments[0]))
    if (!applied || applied.node !== ref.node) return result
    const method = implementation(module, provider.arguments[1], selection)
    return { ...result, ...method }
  }
  return { panel, actionSource, exported }
}
