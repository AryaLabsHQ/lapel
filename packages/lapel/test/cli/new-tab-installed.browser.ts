import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { newTabOnly, outcomes, workspace } from "./browser-surfaces-project.ts"

// Run through tests/browser/installed/run.ts, which owns the offline container.
assert.ok(existsSync("/.dockerenv"))
using tmp = workspace()
assert.deepEqual(await outcomes(newTabOnly(tmp.path), "NewTab"), {
  alone: "passed",
  installed: "passed",
})
console.log("An installed new tab followed synced storage without a worker")
