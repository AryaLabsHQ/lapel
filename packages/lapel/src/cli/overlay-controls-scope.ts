import type { CDPSession } from "playwright"
import type { Locator } from "../testing/controls.ts"
import { BrowserFailure } from "./failure.ts"

// Toolbar targets and page sessions both speak the same CDP commands.
type Session = Pick<CDPSession, "send">

function unique(matches: number[]) {
  if (matches.length > 1) throw new BrowserFailure({ category: "ambiguous" })
  return matches[0]
}

async function select(session: Session, nodeId: number, selector: string) {
  const { nodeIds } = await session.send("DOM.querySelectorAll", { nodeId, selector })
  return unique(nodeIds)
}

// Walk DOM children only. Slotted page controls and nested documents do not
// belong to the shadow tree, even if they contribute to the same AX subtree.
export async function descendants(session: Session, backendNodeId: number) {
  const { node } = await session.send("DOM.describeNode", { backendNodeId, depth: -1 })
  const ids = new Set<number>()
  const pending = [node]
  for (let next = pending.pop(); next; next = pending.pop()) {
    ids.add(next.backendNodeId)
    if (next.children) for (const child of next.children) pending.push(child)
  }
  return ids
}

async function overlay(session: Session, rootId: number, host: string) {
  const nodeId = await select(session, rootId, host)
  if (!nodeId) throw new BrowserFailure({ category: "missing" })
  const { node } = await session.send("DOM.describeNode", { nodeId, depth: 0, pierce: true })
  const shadow = node.shadowRoots?.find((child) => child.shadowRootType === "closed")
  if (!shadow) throw new BrowserFailure({ category: "missing" })
  return { node, shadow }
}

export async function findOverlayHost(session: Session, host: string) {
  const { root } = await session.send("DOM.getDocument", { depth: 0 })
  return (await overlay(session, root.nodeId, host)).node.backendNodeId
}

export async function findControl(session: Session, locator: Locator, host?: string) {
  const { root } = await session.send("DOM.getDocument", { depth: 0 })
  const scope = host === undefined ? root : (await overlay(session, root.nodeId, host)).shadow

  if ("selector" in locator) {
    const nodeId = await select(session, scope.nodeId, locator.selector)
    if (!nodeId) return undefined
    return (await session.send("DOM.describeNode", { nodeId, depth: 0 })).node.backendNodeId
  }

  // A closed root need not have an accessibility node. Query the document
  // and intersect by browser node identity, without a page-side root handle.
  const { nodes } = await session.send("Accessibility.queryAXTree", {
    nodeId: root.nodeId,
    role: locator.role,
    ...(locator.contains ? {} : { accessibleName: locator.name }),
  })
  const members = await descendants(session, scope.backendNodeId)
  const matches = []
  for (const node of nodes) {
    const id = node.backendDOMNodeId
    const name: unknown = node.name?.value
    if (node.ignored || !id || !members.has(id) || node.role?.value !== locator.role) continue
    if (
      typeof name === "string" &&
      (locator.contains ? name.includes(locator.name) : name === locator.name)
    )
      matches.push(id)
  }
  return unique(matches)
}
