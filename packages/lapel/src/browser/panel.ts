import { Effect, Layer } from "effect"
import type { Component, View } from "effect/ui"
import { BrowserHost, type Html } from "effect/ui/html"
import { Bindings } from "../binding.ts"
import type { PanelImplementation } from "../chrome/panel.ts"
import type { PopupSetup } from "../chrome/popup.ts"
import { openFailure } from "./popup.ts"

/** Capture only the host's planned capabilities. The command Layer and mount live in the page's Scope. */
export function setupPanel<
  Name extends string,
  Model,
  Msg,
  Events,
  R,
  V extends View.Elements,
  L,
  H extends "popup" | "newtab",
>(
  panel: PanelImplementation<
    Component.Members<Name, Record<never, never>, Model, Msg, Events, R | Html.Host, V, L> &
      BrowserHost.HtmlRoot<V>,
    R,
    H
  >,
): PopupSetup {
  return Bindings.pipe(
    Effect.map(
      (access) => (root: HTMLElement) =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(() => root.replaceChildren()))
          const services = yield* Layer.build(panel.layer).pipe(
            Effect.provideService(Bindings, access),
          )
          yield* BrowserHost.mountEffect(panel.component, {}, root, {
            head: false,
            fallback: (_, h) => h.text(openFailure(access.host === "newtab" ? "newtab" : "popup")),
          }).pipe(Effect.provideContext(services))
        }),
    ),
  )
}
