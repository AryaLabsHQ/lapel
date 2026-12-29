import type { CDPSession } from "playwright"
import type { Locator } from "../testing/controls.ts"
import { BrowserFailure } from "./failure.ts"

// Toolbar targets and page sessions both speak the same CDP commands.
type Session = Pick<CDPSession, "send">

// An unscoped toolbar owns its whole document, including its web components.
// A fixture page uses {} for light DOM or { host } for the selected overlay.
export type PageScope = { readonly host?: string | undefined }

// These roles take no name from their content, so a new tab matches the text instead.
const announced: ReadonlySet<string> = new Set(["alert", "status", "log"])

/** How to search a document with no selected overlay. */
export interface DocumentSearch {
  /** Match an announcement by its text when it has no name. */
  readonly announcements?: boolean
  /** Take the first element a selector matches instead of requiring one. */
  readonly first?: boolean
}

function authorRoot(type?: string) {
  return type === "open" || type === "closed"
}

function unique(matches: number[]) {
  if (matches.length > 1) throw new BrowserFailure({ category: "ambiguous" })
  return matches[0]
}

async function select(session: Session, nodeId: number, selector: string) {
  const { nodeIds } = await session.send("DOM.querySelectorAll", { nodeId, selector })
  return unique(nodeIds)
}

// Follow DOM ownership, never slot assignments, iframe documents or browser
// internals. An author root can itself contain nested web components.
async function controlTree(session: Session, backendNodeId: number, pierce: boolean) {
  const { node } = await session.send("DOM.describeNode", { backendNodeId, depth: -1, pierce })
  const ids = new Set<number>()
  const shadows: number[] = []
  const pending = [node]
  for (let next = pending.pop(); next; next = pending.pop()) {
    ids.add(next.backendNodeId)
    if (next.children) for (const child of next.children) pending.push(child)
    if (!pierce || !next.shadowRoots) continue
    for (const shadow of next.shadowRoots) {
      if (!authorRoot(shadow.shadowRootType)) continue
      shadows.push(shadow.backendNodeId)
      pending.push(shadow)
    }
  }
  return { ids, shadows }
}

async function overlay(session: Session, rootId: number, host: string) {
  const nodeId = await select(session, rootId, host)
  if (!nodeId) throw new BrowserFailure({ category: "missing" })
  const { node } = await session.send("DOM.describeNode", { nodeId, depth: 0, pierce: true })
  const shadow = node.shadowRoots?.find((child) => authorRoot(child.shadowRootType))
  if (!shadow) throw new BrowserFailure({ category: "missing" })
  return { node, shadow }
}

export async function findOverlayHost(session: Session, host: string) {
  const { root } = await session.send("DOM.getDocument", { depth: 0 })
  return (await overlay(session, root.nodeId, host)).node.backendNodeId
}

async function textOf(session: Session, backendNodeId: number): Promise<unknown> {
  const { object } = await session.send("DOM.resolveNode", { backendNodeId })
  if (!object.objectId) throw new Error("Missing control object")
  const { result } = await session.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    functionDeclaration: "function () { return this.textContent?.trim() }",
    returnByValue: true,
  })
  return result.value
}

export async function findControl(
  session: Session,
  locator: Locator,
  page?: PageScope,
  { announcements, first }: DocumentSearch = {},
) {
  const { root } = await session.send("DOM.getDocument", { depth: 0 })
  const host = page?.host
  const scope = host === undefined ? root : (await overlay(session, root.nodeId, host)).shadow

  if ("selector" in locator) {
    const { selector } = locator
    const nodeId = first
      ? (await session.send("DOM.querySelector", { nodeId: scope.nodeId, selector })).nodeId
      : await select(session, scope.nodeId, selector)
    if (!nodeId) return undefined
    return (await session.send("DOM.describeNode", { nodeId, depth: 0 })).node.backendNodeId
  }

  // A closed root need not have an accessibility node. Query the document
  // and intersect by browser node identity, without a page-side root handle.
  const byText = announcements && announced.has(locator.role)
  const { nodes } = await session.send("Accessibility.queryAXTree", {
    nodeId: root.nodeId,
    role: locator.role,
    ...(locator.contains || byText ? {} : { accessibleName: locator.name }),
  })
  const { ids } = await controlTree(session, scope.backendNodeId, !page || host !== undefined)
  const matches = []
  for (const node of nodes) {
    const id = node.backendDOMNodeId
    if (node.ignored || !id || !ids.has(id) || node.role?.value !== locator.role) continue
    const name: unknown = node.name?.value || (byText ? await textOf(session, id) : undefined)
    if (
      typeof name === "string" &&
      (locator.contains ? name.includes(locator.name) : name === locator.name)
    )
      matches.push(id)
  }
  return unique(matches)
}

// Serialized into a private world. Sample across frames so a transition can
// start after font layout. Never finish, pause or otherwise alter animations.
function settle(this: Document | ShadowRoot, ...shadows: ShadowRoot[]) {
  return new Promise<void>((resolve) => {
    let finished = false
    const done = () => {
      finished = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, 750)
    const sample = () => {
      if (finished) return
      // getAnimations() stops at each shadow boundary.
      const animations = [this, ...shadows].flatMap((root) => root.getAnimations())
      if (this instanceof ShadowRoot) animations.push(...this.host.getAnimations())
      if (
        animations.some(
          (animation) =>
            animation.playState === "running" &&
            animation.playbackRate !== 0 &&
            animation.timeline === document.timeline &&
            Number.isFinite(animation.effect?.getComputedTiming().endTime),
        )
      )
        requestAnimationFrame(sample)
      else done()
    }
    document.fonts.ready.then(() => requestAnimationFrame(sample))
  })
}

export async function waitForPaint(session: Session, host?: string) {
  const { root } = await session.send("DOM.getDocument", { depth: 0 })
  const scope = host === undefined ? root : (await overlay(session, root.nodeId, host)).shadow
  const { shadows } = await controlTree(session, scope.backendNodeId, true)
  const { frameTree } = await session.send("Page.getFrameTree")
  const objectGroup = "lapel-paint"
  const { executionContextId } = await session.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: objectGroup,
  })
  async function resolve(backendNodeId: number) {
    const { object } = await session.send("DOM.resolveNode", {
      backendNodeId,
      executionContextId,
      objectGroup,
    })
    if (!object.objectId) throw new BrowserFailure({ category: "missing" })
    return object.objectId
  }
  try {
    const roots = []
    for (const id of shadows) roots.push({ objectId: await resolve(id) })
    const reply = await session.send("Runtime.callFunctionOn", {
      objectId: await resolve(scope.backendNodeId),
      arguments: roots,
      functionDeclaration: settle.toString(),
      awaitPromise: true,
    })
    if (reply.exceptionDetails) throw new Error("Could not observe paint")
  } finally {
    await session.send("Runtime.releaseObjectGroup", { objectGroup })
  }
}
