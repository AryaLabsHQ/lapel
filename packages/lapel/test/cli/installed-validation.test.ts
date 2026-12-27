import { expect, test } from "bun:test"
import { Diagnostic, type TestRef, validateResources } from "../../src/cli/protocol.ts"

const nodes = [
  { id: "Panel", type: "Browser.Popup" },
  { id: "Worker", type: "Chrome.Worker" },
  { id: "Worker/Read", type: "Chrome.WorkerAction" },
  { id: "Reader", type: "Browser.ContentScript", automatic: { matches: ["https://site.test/*"] } },
]
const base = {
  file: "lapel.tests.ts",
  layer: "browser",
  targets: ["chrome"],
  name: "Offline",
} as const
const installation = { network: "offline", origins: ["https://site.test"] } as const
const cases = [
  { id: "Panel", uses: ["popup"] },
  { id: "Reader", uses: ["storage"] },
  { id: "Worker", uses: ["background"] },
  { id: "Worker", uses: ["popup"], covers: ["Panel", "Worker/Read"] },
]

function reject(ref: TestRef) {
  try {
    validateResources(nodes, [ref], "chrome")
  } catch (error) {
    if (!(error instanceof Diagnostic)) throw error
    return error.fields
  }
  throw new Error("Accepted an impossible installed registration")
}

test("installed popup, script and worker proofs all require a reachable fixture page", () => {
  for (const registration of cases) {
    const ref = { ...base, installation, ...registration }
    expect(reject(ref)).toMatchObject({
      code: "LAPEL_INSTALLATION_TARGET",
      resource: ref.id,
      next: expect.stringContaining("BrowserTest.Page"),
    })
    const valid = { ...ref, uses: [...ref.uses, "page"] }
    expect(reject({ ...valid, installation: { ...installation, origins: [] } })).toMatchObject({
      code: "LAPEL_INSTALLATION_TARGET",
      resource: ref.id,
      next: expect.stringContaining("installation.origins"),
    })
    validateResources(nodes, [valid], "chrome")
  }
})

test("the fixture requirement leaves ordinary popups alone and still checks installed popup bindings", () => {
  const popup = { ...base, id: "Panel", uses: ["popup"] }
  validateResources(nodes, [popup], "chrome")
  expect(reject({ ...popup, installation, uses: ["page"] }).code).toBe("LAPEL_INSTALLATION_TARGET")
})
