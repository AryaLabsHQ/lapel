import { BrowserTest, Fixture } from "@lapeljs/core/testing"
import { Effect } from "effect"
import { Commands } from "./popup.ts"
import { Draft, History, Notes, Panel } from "./resources.ts"

const origin = "https://notebook.test"
const fixture = Fixture.compose(
  { origins: [origin] },
  { storage: { privateDraft: { version: 1, value: "PRIVATE_BEFORE" }, privateSaves: 3 } },
)
const save = { command: Commands.Save }
const uses = {
  page: BrowserTest.Page,
  popup: BrowserTest.Popup,
  storage: BrowserTest.Storage,
  background: BrowserTest.Background,
  network: Fixture.Network,
  faults: Fixture.Faults,
  clock: Fixture.Clock,
}
type Run = Parameters<typeof BrowserTest.scenario<typeof uses>>[1]["run"]

function scenario(name: string, run: Run) {
  return BrowserTest.scenario(name, {
    target: Panel,
    covers: [Commands.Save, Notes.Read],
    installation: fixture.installation,
    uses,
    run: (api) =>
      Effect.gen(function* () {
        yield* fixture.setup(api)
        yield* api.page.open({ url: origin, html: "<main></main>" })
        yield* api.popup.open(Panel)
        yield* api.popup.locator("#root p").expectText("PRIVATE_DRAFT")
        yield* run(api)
      }),
  })
}

const refused = scenario("Refused", ({ popup, storage, faults }) =>
  Effect.gen(function* () {
    const before = yield* storage.checkpoint(["privateDraft", "privateSaves"])
    const refusal = yield* faults.refuseNextWrite(Draft)
    const status = popup.locator("#root p")
    const button = popup.button("PRIVATE_SAVE")
    yield* button.click(save)
    yield* refusal.expectInjected()
    yield* status.expectText("PRIVATE_FAILED")
    yield* storage.expectUnchanged(before)
    yield* popup.expectAction(Notes.Read, { success: "PRIVATE_BEFORE" })
    // The same control recovers without reopening the popup or clearing the fault.
    yield* button.click(save)
    yield* status.expectText("PRIVATE_SAVED")
    yield* storage.expect(Draft, "PRIVATE_NOTE")
  }),
)

const partial = scenario("Partial", ({ popup, storage, faults }) =>
  Effect.gen(function* () {
    // Refuse the second write by its raw key. The first one stays committed.
    const refusal = yield* faults.refuseNextWrite("privateSaves")
    yield* popup.button("PRIVATE_SAVE").click(save)
    yield* refusal.expectInjected()
    yield* popup.locator("#root p").expectText("PRIVATE_FAILED")
    yield* storage.expect(Draft, "PRIVATE_NOTE")
    yield* storage.expectRaw("privateSaves", [], 3)
    yield* popup.expectAction(Notes.Read, { success: "PRIVATE_NOTE" })
  }),
)

const outage = scenario("Outage", ({ page, popup, faults, background }) =>
  Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const down = yield* faults.storageUnavailable()
        yield* popup.expectAction(Notes.Read, { error: "Unavailable" })
        yield* down.expectInjected()
        yield* popup.close()
        // The outage continues in the next worker, then ends with this scope.
        yield* background.terminate()
        yield* page.navigate({ url: `${origin}/next`, html: "<main></main>" })
        yield* background.expectRunning()
        yield* popup.open(Panel)
        yield* popup.expectAction(Notes.Read, { error: "Unavailable" })
      }),
    )
    yield* popup.expectAction(Notes.Read, { success: "PRIVATE_BEFORE" })
    yield* popup.locator("#root p").expectText("PRIVATE_DRAFT")
    yield* popup.button("PRIVATE_SAVE").click(save)
    yield* popup.locator("#root p").expectText("PRIVATE_SAVED")
  }),
)

const lost = scenario("LostReply", ({ popup, storage, faults }) =>
  Effect.gen(function* () {
    const reply = yield* faults.dropNextReply(Notes.Save)
    yield* popup.button("PRIVATE_SAVE").click(save)
    yield* reply.expectInjected()
    yield* popup.locator("#root p").expectText("PRIVATE_UNKNOWN")
    // The write committed exactly once, whatever the popup believes.
    yield* storage.expect(Draft, "PRIVATE_NOTE")
    yield* storage.expectRaw("privateSaves", [], 4)
    yield* popup.expectAction(Notes.Read, { success: "PRIVATE_NOTE" })
  }),
)

const late = scenario("LateReply", ({ popup, faults }) =>
  Effect.gen(function* () {
    const reply = yield* faults.holdNextReply(Notes.Save)
    // Read again after arming. Evidence compares the control around one click.
    yield* popup.locator("#root p").expectText("PRIVATE_DRAFT")
    yield* popup.button("PRIVATE_SAVE").click(save)
    yield* reply.expectInjected()
    yield* popup.locator("#root p").expectText("PRIVATE_SAVING")
    yield* reply.recover()
    yield* popup.locator("#root p").expectText("PRIVATE_SAVED")
    yield* popup.expectAction(Notes.Read, { success: "PRIVATE_NOTE" })
  }),
)

const corrupt = scenario("Corrupt", ({ popup, storage }) =>
  Effect.gen(function* () {
    yield* storage.corrupt(Draft)
    yield* storage.corrupt(History, "privateSaves")
    yield* popup.expectAction(Notes.Read, { error: "Damaged" })
    yield* popup.button("PRIVATE_SAVE").click(save)
    yield* popup.locator("#root p").expectText("PRIVATE_SAVED")
    yield* storage.expectRaw("privateSaves", [], 1)
    yield* popup.expectAction(Notes.Read, { success: "PRIVATE_NOTE" })
  }),
)

const clock = scenario("Clock", ({ popup, storage, clock, network }) =>
  Effect.gen(function* () {
    yield* network.reconnect()
    yield* clock.pause()
    yield* popup.expectAction(Notes.SaveLater, {
      payload: "PRIVATE_LATER",
      success: undefined,
    })
    yield* clock.advance("29999 millis")
    yield* storage.expect(Draft, "PRIVATE_BEFORE")
    yield* clock.advance("1 millis")
    yield* storage.expect(Draft, "PRIVATE_LATER")
    yield* clock.resume()
    yield* network.disconnect()
    yield* popup.locator("#root p").expectText("PRIVATE_DRAFT")
    yield* popup.button("PRIVATE_SAVE").click(save)
    yield* popup.locator("#root p").expectText("PRIVATE_SAVED")
    yield* popup.expectAction(Notes.Read, { success: "PRIVATE_NOTE" })
  }),
)

const reopened = scenario("Reopened", ({ page, popup, background, network }) =>
  Effect.gen(function* () {
    const expectOnline = (success: boolean) => popup.expectAction(Notes.Online, { success })
    yield* network.reconnect()
    yield* expectOnline(true)
    yield* popup.close()
    yield* popup.open(Panel)
    yield* expectOnline(true)
    yield* network.disconnect()
    yield* expectOnline(false)
    yield* network.reconnect()
    yield* popup.close()
    yield* background.terminate()
    yield* page.navigate({ url: `${origin}/again`, html: "<main></main>" })
    yield* background.expectRunning()
    yield* popup.open(Panel)
    yield* expectOnline(true)
    yield* popup.locator("#root p").expectText("PRIVATE_DRAFT")
    yield* popup.button("PRIVATE_SAVE").click(save)
    yield* popup.locator("#root p").expectText("PRIVATE_SAVED")
    yield* popup.expectAction(Notes.Read, { success: "PRIVATE_NOTE" })
  }),
)

// Complete, correct observations around a fault that never fired.
const unused = scenario("Unused", ({ popup, faults }) =>
  Effect.gen(function* () {
    yield* faults.refuseNextWrite("neverWritten")
    yield* popup.button("PRIVATE_SAVE").click(save)
    yield* popup.locator("#root p").expectText("PRIVATE_SAVED")
    yield* popup.expectAction(Notes.Read, { success: "PRIVATE_NOTE" })
  }),
)
const missed = scenario("Missed", ({ faults }) =>
  Effect.gen(function* () {
    const refusal = yield* faults.refuseNextWrite("neverWritten")
    yield* refusal.expectInjected()
  }),
)

export default process.env.LAPEL_RECOVERY === "unproven"
  ? [unused, missed, refused]
  : [refused, partial, outage, lost, late, corrupt, clock, reopened]
