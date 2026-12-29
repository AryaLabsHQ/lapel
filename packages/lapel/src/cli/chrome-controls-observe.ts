import { Schema } from "effect"
import type { CDPSession } from "playwright"
import type { Control } from "../testing/controls.ts"
import { Measurement } from "./failure.ts"

const bounds = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
})
const result = Schema.Struct({
  status: Schema.Literals(["ok", "hidden", "disabled", "covered", "mismatch"]),
  box: Schema.optionalKey(bounds),
  slottedText: Schema.optionalKey(Schema.Boolean),
  measurement: Schema.optionalKey(Measurement),
})
type Result = typeof result.Type
type Point = Pick<typeof bounds.Type, "x" | "y">

// Serialized as one fixed function. Locators, text and requested values are
// CDP arguments. Never return document text or input values to the runner.
function inspect(this: Element, control: Control, point: Point | null, other?: Element): Result {
  const test = (pass: boolean): Result => ({ status: pass ? "ok" : "mismatch" })
  const size = (
    kind: (typeof Measurement.Type)["kind"],
    actual: number,
    expected: number,
  ): Result => ({
    status: "mismatch",
    ...(Math.max(actual, expected) <= 1_000_000
      ? { measurement: { kind, actual: Math.round(actual), expected } }
      : {}),
  })
  const visible = (el: Element) =>
    el.isConnected &&
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getClientRects().length > 0
  const family = (name: string) => name.trim().replace(/^["']|["']$/g, "")
  const root = this.getRootNode()
  const focused =
    (root instanceof Document || root instanceof ShadowRoot) && root.activeElement === this
  const disabled = this.matches(":disabled") || !!this.closest('[aria-disabled="true"],[inert]')
  if (document.readyState !== "complete") return { status: "hidden" }
  switch (control.kind) {
    case "expectSize":
      if (innerWidth !== control.width) return size("width", innerWidth, control.width)
      if (innerHeight !== control.height) return size("height", innerHeight, control.height)
      return test(true)
    case "expectNoLoopingAnimations":
      return test(
        !document
          .getAnimations()
          .some((a) => a.playState === "running" && a.effect?.getTiming().iterations === Infinity),
      )
    case "expectFontsLoaded": {
      const loaded = Array.from(document.fonts)
        .filter((face) => face.status === "loaded")
        .map((face) => family(face.family))
      return test(control.families.every((name) => loaded.includes(name)))
    }
  }
  if (!visible(this)) return { status: "hidden" }
  const rect = this.getBoundingClientRect()
  const style = getComputedStyle(this)
  switch (control.kind) {
    case "expectVisible":
      return test(rect.width > 0 && rect.height > 0)
    case "expectDisabled":
      return test(disabled === control.value)
    case "expectFocused":
      return test(focused === control.value)
    case "expectChecked":
      if (this instanceof HTMLInputElement && ["checkbox", "radio"].includes(this.type))
        return test(!this.indeterminate && this.checked === control.value)
      return test(this.ariaChecked === String(control.value))
    case "expectSelected":
      if (this instanceof HTMLOptionElement) return test(this.selected === control.value)
      return test(this.ariaSelected === String(control.value))
    case "expectValue":
      return test("value" in this && this.value === control.value)
    case "expectCaret":
      return test(
        (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) &&
          this.selectionStart === control.index &&
          this.selectionEnd === control.index,
      )
    case "expectText":
      return test(
        control.contains
          ? !!this.textContent?.includes(control.text)
          : this.textContent === control.text,
      )
    case "expectNoText": {
      // Collapsed details must not contribute hidden text.
      const text = this instanceof HTMLElement ? this.innerText : (this.textContent ?? "")
      return test(
        !(control.ignoreCase
          ? text.toLowerCase().includes(control.text.toLowerCase())
          : text.includes(control.text)),
      )
    }
    case "expectAttribute": {
      const value = this.getAttribute(control.attribute)
      return test(
        value !== null &&
          (control.contains ? value.includes(control.value) : value === control.value),
      )
    }
    case "expectFont":
      return test(family(style.fontFamily.split(",")[0] ?? "") === control.family)
    case "expectColor": {
      const color = style.getPropertyValue(control.property).trim()
      const swatch = document.createElement("canvas").getContext("2d")
      if (!swatch || !CSS.supports("color", color)) return test(false)
      swatch.fillStyle = color
      swatch.fillRect(0, 0, 1, 1)
      const [red = 0, , blue = 0] = swatch.getImageData(0, 0, 1, 1).data
      const values = { red, blue }
      return test(values[control.greater] > values[control.less])
    }
    case "expectMinTarget":
      if (rect.width < control.width) return size("width", rect.width, control.width)
      if (rect.height < control.height) return size("height", rect.height, control.height)
      return test(true)
    case "expectAbove":
      return test(!!other && visible(other) && rect.top < other.getBoundingClientRect().top)
    case "expectNoOverflow":
      return this.scrollWidth > this.clientWidth
        ? size("scrollWidth", this.scrollWidth, this.clientWidth)
        : test(true)
    case "expectSingleLine":
    case "expectMaxPadding": {
      const range = document.createRange()
      range.selectNodeContents(this)
      if (control.kind === "expectMaxPadding")
        return test(rect.width - range.getBoundingClientRect().width <= control.pixels)
      const text = document.createTreeWalker(this, NodeFilter.SHOW_TEXT)
      const lines = new Set<number>()
      while (text.nextNode()) {
        range.selectNodeContents(text.currentNode)
        for (const box of range.getClientRects()) {
          if (!box.width) continue
          lines.add(Math.round(box.top))
        }
      }
      return lines.size === 1 ? test(true) : size("lines", lines.size, 1)
    }
    case "expectNoTransition": {
      const durations = style.transitionDuration.split(",").map(parseFloat)
      return test(
        !style.transitionProperty
          .split(",")
          .some(
            (property, i) =>
              ["all", control.property].includes(property.trim()) &&
              (durations[i % durations.length] ?? 0) > 0,
          ),
      )
    }
    case "screenshot":
    case "expectScreenshot":
      if (
        (control.locator || this !== document.documentElement) &&
        Math.max(rect.width, rect.height) * devicePixelRatio > 4096
      )
        return test(false)
      return {
        status: "ok",
        box: {
          x: rect.left + scrollX,
          y: rect.top + scrollY,
          width: rect.width,
          height: rect.height,
        },
      }
    case "hover":
    case "pointerDown":
    case "pointerUp":
    case "click": {
      if (disabled && control.kind !== "hover" && control.kind !== "pointerUp")
        return { status: "disabled" }
      if (
        !point &&
        (rect.top < 0 || rect.bottom > innerHeight || rect.left < 0 || rect.right > innerWidth)
      )
        this.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" })
      const box = this.getBoundingClientRect()
      const x = point?.x ?? (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2
      const y = point?.y ?? (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2
      // Chrome returns light DOM when the pointer is over content projected
      // through a slot. Ask the slot itself, even in a closed root where
      // assignedSlot is hidden. A bare text node retargets to the entire host,
      // so only allow hits within that text's painted bounds.
      let slottedText = false
      const throughSlot = (target: Element, hit: Element) => {
        // A forwarding slot may override pointer-events on the inner slot.
        // Follow the chain to the slot whose style the text inherits.
        const slots = new Set(target.querySelectorAll("slot"))
        for (const slot of slots) {
          if (!(slot instanceof HTMLSlotElement)) continue
          const assigned = slot.assignedNodes()
          for (const node of assigned.length ? assigned : slot.childNodes) {
            if (node instanceof HTMLSlotElement && node.getRootNode() instanceof ShadowRoot) {
              slots.add(node)
              continue
            }
            if (node.contains(hit)) return true
            // The forwarding component can wrap its slot in a label or span.
            if (node instanceof Element && node.getRootNode() instanceof ShadowRoot)
              for (const nested of node.querySelectorAll("slot")) slots.add(nested)
            if (node instanceof Text && hit === node.parentElement) {
              // A non-interactive slot lets the pointer fall through to the
              // same host without activating the control.
              const style = getComputedStyle(slot)
              if (style.pointerEvents === "none" || style.visibility !== "visible") continue
              const range = document.createRange()
              range.selectNodeContents(node)
              for (const { left, right, top, bottom } of range.getClientRects())
                if (left <= x && x < right && top <= y && y < bottom) {
                  slottedText = true
                  return true
                }
            }
          }
        }
        return false
      }
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- Walk from the element to each shadow host.
      let target = this
      for (;;) {
        const owner = target.getRootNode()
        if (!(owner instanceof ShadowRoot || owner instanceof Document))
          return { status: "covered" }
        const hit = owner.elementFromPoint(x, y)
        if (
          !hit ||
          !(target.contains(hit) || (owner instanceof ShadowRoot && throughSlot(target, hit)))
        )
          return { status: "covered" }
        if (owner instanceof Document) break
        target = owner.host
      }
      return {
        status: "ok",
        box: { x, y, width: box.width, height: box.height },
        slottedText,
      }
    }
    case "fill":
    case "type":
      if (this instanceof HTMLElement && this.isContentEditable)
        return disabled ? { status: "disabled" } : test(true)
      if (
        !(this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) ||
        (this instanceof HTMLInputElement &&
          !["text", "number", "email", "tel", "search", "password", "url"].includes(this.type)) ||
        this.readOnly
      )
        return test(false)
      return disabled ? { status: "disabled" } : test(true)
    case "press":
      return disabled ? { status: "disabled" } : test(true)
    default:
      return test(false)
  }
}

export async function observeControl(
  session: Pick<CDPSession, "send">,
  control: Control,
  node: number,
  { other, point }: { other?: number | undefined; point?: Point } = {},
): Promise<Result> {
  const objectGroup = "lapel-inspect"
  // Page scripts must not intercept DOM calls on nodes from a closed root.
  const { frameTree } = await session.send("Page.getFrameTree")
  const { executionContextId } = await session.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: objectGroup,
  })
  async function resolve(backendNodeId: number) {
    const { object } = await session.send("DOM.resolveNode", {
      backendNodeId,
      objectGroup,
      executionContextId,
    })
    if (!object.objectId) throw new Error("Missing control object")
    return object.objectId
  }
  try {
    const objectId = await resolve(node)
    const reply = await session.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: inspect.toString(),
      arguments: [
        { value: control },
        { value: point ?? null },
        ...(other === undefined ? [] : [{ objectId: await resolve(other) }]),
      ],
      returnByValue: true,
    })
    if (reply.exceptionDetails || !Schema.is(result)(reply.result.value))
      throw new Error("Control inspection failed")
    const observation = reply.result.value
    // A host's ::before or ::after can obscure its projected text. Both
    // retarget to the host in elementFromPoint, but CDP exposes the pseudo.
    if (observation.slottedText && observation.box) {
      const { cssLayoutViewport } = await session.send("Page.getLayoutMetrics")
      const { backendNodeId } = await session.send("DOM.getNodeForLocation", {
        x: Math.floor(observation.box.x + cssLayoutViewport.pageX),
        y: Math.floor(observation.box.y + cssLayoutViewport.pageY),
      })
      const { node } = await session.send("DOM.describeNode", { backendNodeId, depth: 0 })
      if (node.pseudoType) return { status: "covered" }
    }
    return observation
  } finally {
    await session.send("Runtime.releaseObjectGroup", { objectGroup })
  }
}
