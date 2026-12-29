import assert from "node:assert/strict"
import { outcomes, workspace } from "../cli/browser-surfaces-project.ts"
import { deferredProject } from "./workspace.ts"

// Run in the isolated display: bun run test:firefox bun packages/lapel/test/deferred/firefox.ts
assert.equal(process.env.LAPEL_FIREFOX_NATIVE, "1", "Run through bun run test:firefox")
using temp = workspace()
assert.deepEqual(await outcomes(deferredProject(temp.path), "Panel", "firefox"), {
  deferred: "passed",
})
console.log("Firefox popup ran a compute worker, its restart after a crash and a lazy module")
