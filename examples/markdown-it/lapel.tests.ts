import { forTargets, play, scene, story, toolbar } from "@lapeljs/core/testing"
import { targets } from "./extension.ts"
import browser from "./test/Browser.cases.ts"
import * as cases from "./test/Panel.cases.ts"

const id = "Panel/CopyPage"
const source = import.meta.resolve("./test/Panel.cases.ts")

export default [
  story(id, source, cases.story),
  scene(id, source, cases.scene),
  scene(id, source, cases.emptyCopy),
  play(id, source, cases.play),
  play(id, source, cases.storageDefect),
  play(id, source, cases.failedCopy),
  play(id, source, cases.unreachable),
  toolbar(id, import.meta.url, {
    html: "<title>Field notes</title><h2>Morning</h2><p>Bring water.</p>",
    click: "#convert button",
    expect: { selector: "pre", text: "## Morning", clipboardAttempts: 1 },
  }),
  play("Panel/StartPicker", source, cases.pickerReady),
  ...targets.map((target) =>
    forTargets([target.name], play("Panel/OpenShortcuts", source, cases.shortcutSettings(target))),
  ),
  ...browser,
]
