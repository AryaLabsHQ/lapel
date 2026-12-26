import { expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { projectReport } from "../../src/cli/report.ts"

const starter = join(import.meta.dir, "../../src/cli/starter")
function project() {
  const root = join(import.meta.dir, "../../.lapel")
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, "diagnostics-"))
  cpSync(starter, temp.path, { recursive: true })
  return temp
}

test("a rejected host names the implementation, field, expected host and next lookup", async () => {
  using temp = project()
  writeFileSync(
    join(temp.path, "page.ts"),
    `
    import {Page} from "./resources.ts"
    import * as Chrome from "lapel/chrome"
    export default Page.implement({
      Mark: {uses:{close:Chrome.closePopup},run:()=>{throw new Error("PRIVATE")}},
    })
  `,
  )
  const result = await projectReport("check", join(temp.path, "extension.ts"), "changed")
  expect(result).toMatchObject({
    ok: false,
    code: "LAPEL_BINDING_HOST",
    phase: "plan",
    source: "page.ts",
    resource: "Page/Mark",
    field: "Mark.uses.close",
    binding: "Popup/close",
    expected: ["popup"],
    actual: "content",
    next: "bun lapel api Chrome.closePopup --json",
  })
  expect(JSON.stringify(result)).not.toContain("PRIVATE")
  expect(JSON.stringify(result)).not.toContain(temp.path)
})

test("a missing implementation never discloses the absolute module URL", async () => {
  using temp = project()
  writeFileSync(join(temp.path, "page.ts"), "export default {}")
  const result = await projectReport("inspect", join(temp.path, "extension.ts"))
  expect(result).toMatchObject({
    ok: false,
    code: "LAPEL_ACTION_CONTRACT",
    phase: "plan",
    source: "page.ts",
    resource: "Page",
  })
  expect(JSON.stringify(result)).not.toContain("file:///")
  expect(JSON.stringify(result)).not.toContain(temp.path)
})
