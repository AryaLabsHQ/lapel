import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Extension } from "@lapeljs/core"
import { build } from "@lapeljs/core/build"
import { Effect } from "effect"

const entry = `
import * as Chrome from "@lapeljs/core/chrome"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
export const Page = Chrome.NewTab("Page", { title: "Page", entry: import.meta.url, styles: ["./page.css"] })
const message = UiSchema.TaggedEnum({ Ready: {} })
const component = Html.component({ name: "Page", model: Schema.Struct({}), message }).make({
  init: ($) => $.set({}),
  update: ($) => $.model,
  view: (h) => h.p("Page"),
})
export default Page.implement({ component, commands: Page.commands(message) })
`

/** Build a new tab whose stylesheet refers to one address. */
async function styled(address: string, run: (outdir: string) => Promise<void> | void) {
  using temp = mkdtempDisposableSync(join(import.meta.dir, "styles-"))
  const publicDir = join(temp.path, "public")
  const outdir = join(temp.path, "dist")
  mkdirSync(join(publicDir, "fonts"), { recursive: true })
  for (const name of ["fonts/mono.woff2", "fonts/with space.woff2", "fonts/.hidden.woff2"]) {
    writeFileSync(join(publicDir, name), "font")
  }
  writeFileSync(join(temp.path, "secret.woff2"), "outside public")
  writeFileSync(join(temp.path, "page.ts"), entry)
  writeFileSync(
    join(temp.path, "page.css"),
    `@font-face { font-family: X; src: url("${address}") }`,
  )
  const source = pathToFileURL(join(temp.path, "page.ts")).href
  const { Page } = await import(source)
  const definition = Extension.at(
    Extension.make("Demo", { name: "Demo", version: "1" }, Page),
    source,
  )
  const result = build(definition, { outdir, publicDir })
  // Await here so the temporary project outlives the build.
  return await Effect.runPromise(
    result.pipe(
      Effect.andThen(Effect.promise(async () => run(outdir))),
      Effect.as(undefined),
      Effect.catch((error) => Effect.succeed(error)),
    ),
  )
}

test.each(["/fonts/mono.woff2", "/fonts/mono.woff2?v=2#latin", "/fonts/with%20space.woff2"])(
  "a root-relative url(%s) to a public file is left in place",
  async (address) => {
    const error = await styled(address, async (outdir) => {
      const css = await Bun.file(join(outdir, "newtab.css")).text()
      expect(css).toContain(address)
      expect(css).not.toContain("data:")
      expect(existsSync(join(outdir, "fonts/mono.woff2"))).toBe(true)
    })
    expect(error).toBeUndefined()
  },
)

test.each([
  "/fonts/missing.woff2",
  "/fonts",
  "/fonts/.hidden.woff2",
  "/../secret.woff2",
  "/%2e%2e/secret.woff2",
])("url(%s) without a packaged file fails the build", async (address) => {
  const error = await styled(address, () => {
    throw new Error("Unexpected build")
  })
  expect(error).toMatchObject({ _tag: "BuildError" })
  // The failure is the stylesheet reference, and nothing else about the project.
  expect(String(error?.cause instanceof AggregateError && error.cause.errors)).toContain(address)
})
