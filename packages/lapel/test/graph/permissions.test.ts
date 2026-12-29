import { expect, test } from "bun:test"
import { Extension } from "@lapeljs/core"
import { plan } from "@lapeljs/core/build"
import * as Chrome from "@lapeljs/core/chrome"
import * as Firefox from "@lapeljs/core/firefox"
import * as Safari from "@lapeljs/core/safari"
import { Effect } from "effect"

const metadata = { name: "Example", version: "1" }

test("permissions are kept without a worker, with every declaring resource's reason", async () => {
  const graph = await Effect.runPromise(
    plan(
      Extension.make(
        "Example",
        metadata,
        Effect.all([
          Chrome.Permissions("Access", {
            permissions: { activeTab: "Granted since 1.0", debugger: "Kept for requests" },
          }),
          Chrome.Permissions("Archive", { permissions: { activeTab: "Archive pages" } }),
        ]),
      ),
    ),
  )
  expect(graph.manifest.permissions).toEqual(["activeTab", "debugger"])
  expect(graph.manifest.background).toBeUndefined()
  expect(graph.manifest.action).toBeUndefined()
  expect(graph.permissions).toEqual({
    activeTab: ["Access: Granted since 1.0", "Archive: Archive pages"],
    debugger: ["Access: Kept for requests"],
  })
  expect(graph.grants).toEqual({
    Access: { activeTab: "Granted since 1.0", debugger: "Kept for requests" },
    Archive: { activeTab: "Archive pages" },
  })
})

test.each([
  ["firefox", Firefox.Target({ id: "example@example.org" })],
  ["safari", Safari.Target()],
] as const)("permissions require Chrome, not %s", async (name, target) => {
  const error = await Effect.runPromise(
    plan(
      Extension.make(
        "Example",
        { ...metadata, targets: [target] },
        Chrome.Permissions("Access", { permissions: { activeTab: "Kept" } }),
      ),
      name,
    ).pipe(Effect.flip),
  )
  expect(error.details).toMatchObject({
    code: "LAPEL_TARGET_UNSUPPORTED",
    resource: "Access",
    capability: "Chrome.Permissions",
  })
})

test.each([
  ["an unsupported name", { tabs: "Read tabs" }],
  ["an empty reason", { activeTab: " " }],
  ["no permission", {}],
])("permissions reject %s", async (_, permissions) => {
  const error = await Effect.runPromise(
    plan(
      Extension.make(
        "Example",
        metadata,
        // @ts-expect-error unchecked declarations are validated while planning
        Chrome.Permissions("Access", { permissions }),
      ),
    ).pipe(Effect.flip),
  )
  expect(error.details).toMatchObject({
    code: "LAPEL_PERMISSIONS_CONTRACT",
    resource: "Access",
    field: "permissions",
  })
})
