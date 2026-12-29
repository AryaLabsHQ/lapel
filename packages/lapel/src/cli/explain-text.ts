import type { explain } from "./explain.ts"

function location(site?: { file: string; line?: number; name?: string }) {
  if (!site) return "unknown"
  return `${site.file}${site.line ? `:${site.line}` : ""}${site.name ? ` (${site.name})` : ""}`
}

function row(...columns: (string | false)[]) {
  return columns.filter(Boolean).join("  ")
}

export function describeExplanation(result: object) {
  const data = result as ReturnType<typeof explain>
  return [
    `${data.id}  ${data.type}  ${data.target}`,
    `Definition  ${location(data.definition)}`,
    ...(data.entry ? [`Entry  ${data.entry}`] : []),
    ...(data.automatic ? ["Runs by itself when the page opens"] : []),
    ...(data.service ? ["Mount service, held by a mounted element"] : []),
    ...(data.commandHandler ? [`Command handler  ${location(data.commandHandler)}`] : []),
    ...data.uiHandlers.map(
      (site) => `${data.subscription ? "Subscription" : "UI dispatch"}  ${location(site)}`,
    ),
    ...data.invalidates.map((id) => `Invalidates  ${id}`),
    ...data.bindings.map((edge) =>
      row(
        `${edge.from} → ${edge.operation} → ${edge.to}`,
        edge.operation !== edge.transport && edge.transport,
        edge.permissions.join(", "),
      ),
    ),
    ...data.actions.flatMap((action) => [
      row(
        action.id,
        action.definition ?? "unknown",
        action.from.length > 0 && `callers ${action.from.join(", ")}`,
        action.hasAuthorizationPolicy && "authorization policy",
      ),
      `  Binding  ${location(action.binding)}`,
      ...("service" in action
        ? [`  Service  ${location(action.service)}  ${action.selector ?? "unknown"}`]
        : []),
      `  Handler  ${location(action.handler)}`,
      ...(action.persistenceSites ?? []).map(
        (site) => `  Related storage helper  ${location(site)}`,
      ),
    ]),
    `Reachable permissions  ${data.permissions.join(", ") || "none"}`,
    ...(data.worker
      ? [
          `${data.worker.id} grants  ${data.worker.permissions.join(", ") || "none"}  host patterns ${data.worker.hostPermissionCount}`,
        ]
      : []),
    ...data.persistence.map(
      (item) =>
        `Storage binding  ${item.id}  ${item.definition ?? "unknown"}  via ${item.via.join(", ")}`,
    ),
    `Related tests (${data.tests.length}, not run)`,
    ...data.tests.map(
      (test) =>
        `  ${test.id}  ${test.layer} #${test.case}  ${test.file ?? "unknown"}${test.name ? `  ${test.name}` : ""}`,
    ),
    ...data.unknowns.map((item) => `Unknown  ${item}`),
  ].join("\n")
}
