import { Locator } from "effect/ui/testing"

/** Match a rendered boolean property, even before a custom element upgrades and sets ARIA. */
export function expectChecked(locator: Locator.Locator, checked = true) {
  return Locator.make(`${locator.description} checked=${checked}`, (root) =>
    locator.all(root).filter((node) => node.props?.checked === checked),
  )
}
