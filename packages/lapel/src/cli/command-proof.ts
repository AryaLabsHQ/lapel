import type { TargetName } from "../target.ts"
import type { Inspection, VerificationPlan } from "./change-select.ts"
import { storageOperation } from "./discovery/sources.ts"
import { currentSteps } from "./installed-proof.ts"
import {
  automaticJourney,
  type AutomaticProblem,
  type Departure,
  followAutomatic,
  followInput,
  followPersistence,
  followRefusal,
  inputJourney,
  type InputProblem,
  persistenceJourney,
  type PersistenceProblem,
  refusalJourney,
} from "./page-journey.ts"
import { completeGroup, type GradedReceipt, type Scenario } from "./proof.ts"
import type { TestRef } from "./protocol.ts"

type Node = Inspection["nodes"][number]
type Nodes = readonly Node[]
type Grade = "native-input" | "browser-triggered" | "simulated"

const grades = {
  native: "native-input",
  browser: "browser-triggered",
  fixture: "simulated",
} as const satisfies Record<Scenario["steps"][number]["mode"], Grade>

/** The kind of proof a page command needs. Undefined for anything that isn't one. */
export function commandKind(node: Pick<Node, "type" | "role"> | undefined) {
  if (!node || node.role === "service") return
  const input = node.role === undefined
  switch (node.type) {
    case "Browser.PopupCommand":
      return input ? "popup.command" : "popup.automatic"
    case "Chrome.NewTabCommand":
      return input ? "newTab.command" : "newTab.automatic"
    case "Chrome.ContentCommand":
      return input ? "overlay.command" : "overlay.automatic"
  }
}

function* passedCases(tests: readonly TestRef[], receipts: readonly GradedReceipt[]) {
  for (const receipt of receipts) {
    if (receipt.layer !== "browser" || receipt.stale || receipt.status === "stale") continue
    const group = tests.filter((test) => test.id === receipt.id && test.layer === "browser")
    if (!completeGroup(receipt, group)) continue
    for (const [index, scenario] of receipt.scenarios.entries()) {
      const test = group[index]
      if (test && scenario.status === "passed") yield { test, scenario }
    }
  }
}

/** Commands that scenarios without an installation covered and showed at work. */
export function ordinaryCommands(
  nodes: Nodes,
  tests: readonly TestRef[],
  receipts: readonly GradedReceipt[],
) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const found = new Map<string, ReturnType<typeof evidence>>()
  const evidence = (
    id: string,
    required: NonNullable<ReturnType<typeof commandKind>>,
    scenario: string,
    { mode, ...journey }: NonNullable<ReturnType<typeof inputJourney | typeof automaticJourney>>,
  ) => ({ id, required, status: "passed", scenario, grade: grades[mode], ...journey }) as const
  for (const { test, scenario } of passedCases(tests, receipts)) {
    if (test.installation) continue
    for (const id of test.covers ?? []) {
      const required = commandKind(byId.get(id))
      if (!required) continue
      const journey = (required.endsWith(".automatic") ? automaticJourney : inputJourney)(
        id,
        scenario.steps,
      )
      if (journey && (!found.has(id) || "followed" in journey))
        found.set(id, evidence(id, required, scenario.name, journey))
    }
  }
  return [...found.values()]
}

// Follow only what the page itself does. A document or worker it calls has a lifetime of its own.
function writesStorage(page: Node, nodes: ReadonlyMap<string, Node>) {
  const host = page.type === "Chrome.NewTab" ? "newtab" : "popup"
  const ids = new Set([page.id])
  for (const id of ids) {
    if (storageOperation.test(id) && /\/(?:write|remove)$/.test(id)) return true
    for (const edge of nodes.get(id)?.uses ?? [])
      if (edge.transport === "local" && (edge.host === undefined || edge.host === host))
        ids.add(edge.id)
  }
  return false
}

/** Everything verify --strict asks of the affected resources, limited to what the target can show. */
export function strictCoverage(
  nodes: Nodes,
  { affected, coverage }: Pick<VerificationPlan, "affected" | "coverage">,
  target: TargetName,
): VerificationPlan["coverage"] {
  const ids = new Set(affected.ids)
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const reached = nodes.filter((node) => ids.has(node.id)).sort((a, b) => (a.id < b.id ? -1 : 1))
  const commands = reached.filter((node) => commandKind(node))
  const pick = (from: Nodes) => from.map(({ id }) => id)
  const unverifiedCommands = pick(commands.filter((node) => !node.role))
  const unverifiedAutomatic = pick(commands.filter((node) => node.role))
  // Safari drives no page and Firefox only its popup, without a way to refuse a write.
  const pages = reached.filter(
    (node) =>
      ((target !== "safari" && node.type === "Browser.Popup") ||
        (target === "chrome" && node.type === "Chrome.NewTab")) &&
      writesStorage(node, byId),
  )
  return {
    ...coverage,
    ...(unverifiedCommands.length && { unverifiedCommands }),
    ...(unverifiedAutomatic.length && { unverifiedAutomatic }),
    ...(pages.length && { unverifiedPersistence: pick(pages) }),
    ...(pages.length && target === "chrome" && { unverifiedRefusal: pick(pages) }),
  }
}

/** Where a page's writes were shown to survive leaving it, and to be refused. */
export function lifecycleEvidence(
  { unverifiedPersistence = [], unverifiedRefusal = [] }: VerificationPlan["coverage"],
  tests: readonly TestRef[],
  receipts: readonly GradedReceipt[],
) {
  const cases = [...passedCases(tests, receipts)]
  const persistence = unverifiedPersistence.flatMap((id) => {
    const found = cases.flatMap(({ scenario }) => {
      const journey = persistenceJourney(id, currentSteps(scenario))
      return journey ? [{ scenario: scenario.name, ...journey }] : []
    })
    const best =
      found.find(({ closed }) => closed === ("same-task" satisfies Departure)) ?? found[0]
    return best
      ? [{ id, required: "lifecycle.persistence", status: "passed", ...best } as const]
      : []
  })
  const refusal = unverifiedRefusal.flatMap((id) => {
    for (const { test, scenario } of cases) {
      const steps = currentSteps(scenario)
      const outcome = refusalJourney(id, steps)?.outcome ?? workerRefusal(test, id, steps)
      if (outcome)
        return [
          {
            id,
            required: "lifecycle.refusal",
            status: "passed",
            scenario: scenario.name,
            outcome,
          } as const,
        ]
    }
    return []
  })
  return [...persistence, ...refusal]
}

// An installed scenario can refuse a write at the worker while it targets the page.
function workerRefusal(test: TestRef, page: string, steps: Scenario["steps"]) {
  if (!test.installation || test.id !== page) return
  const armed = steps.findIndex(({ op }) => op === "fault.refuseWrite")
  const confirmed = steps.findIndex(
    ({ op }, index) => index > armed && op === "fault.expectInjected",
  )
  return armed >= 0 && confirmed >= 0 ? ("fault.expectInjected" as const) : undefined
}

const table = (id: string) => `Commands.${id.slice(id.indexOf("/") + 1)}`

function automaticGuidance(command: string, type: Node["type"] | undefined, follows: boolean) {
  const [where, open, check] =
    type === "Chrome.ContentCommand"
      ? [
          "an installed scenario",
          "doc.expectScript(<overlay>)",
          'doc.overlay("<host>").locator("<selector>").expectText',
        ]
      : type === "Chrome.NewTabCommand"
        ? ["a new tab scenario", "newTab.open(<newTab>)", "tab.expectText"]
        : ["a popup scenario", "page.open and popup.open(<popup>)", "popup.expectText"]
  const read = type === "Chrome.ContentCommand" ? "" : '"<selector>", '
  const line = `Add covers: [${command}] to ${where}. After ${open} and before any click: yield* ${check}(${read}"<result>").`
  return follows
    ? `${line} If it follows storage, also seed a new value while the page is open, storage.seed({ <key>: <new value> }), and check that the same text changes. A first value alone can come from the page's initial state.`
    : line
}

/** The exact line that would prove one gap. */
export function guidance(
  id: string,
  node: Pick<Node, "type" | "role"> | undefined,
  target: TargetName,
) {
  const command = table(id)
  switch (commandKind(node)) {
    case "popup.command":
      return `Add covers: [${command}] to a popup scenario, then yield* popup.click("<selector>", { command: ${command} }) and check what changed: clipboard.expectText, storage.expect, popup.expectText on one selector before and after the click, or a page check before and after it.`
    case "newTab.command":
      return `Add covers: [${command}] to a new tab scenario, then yield* tab.click("<selector>", { command: ${command} }) and check what changed: storage.expect, or tab.expectText on one selector before and after the click.`
    case "overlay.command":
      return `Add covers: [${command}] to an installed scenario, then yield* doc.expectScript(<overlay>) and yield* doc.overlay("<host>").button("<name>").click({ command: ${command} }), and check what changed: storage.expect, or expectText on one locator before and after the click.`
    case "popup.automatic":
    case "newTab.automatic":
    case "overlay.automatic":
      return automaticGuidance(command, node?.type, node?.role === "subscription")
  }
  switch (node?.type) {
    case "Chrome.WorkerAction":
      return `Add covers: [<worker>.${id.slice(id.indexOf("/") + 1)}] to an installed scenario and yield* doc.expectAction(<script>, <worker>.${id.slice(id.indexOf("/") + 1)}, { payload, success }), or popup.expectAction from an open popup.`
    case "Chrome.Worker":
      return "In an installed scenario: yield* background.terminate(), open the page or popup that wakes the worker, then yield* background.expectRunning()."
    case "Browser.ContentScript":
      return `In an installed scenario on a matching page: yield* doc.expectScript(<script>), then check what ${id} changed with doc.expectAttached or storage.expect.`
    case "Browser.Popup":
      return 'Add a popup scenario: yield* page.open({ html: "<p>Page</p>" }) and yield* popup.open(<popup>), then yield* popup.expectText("<selector>", "<text>").'
    case "Chrome.NewTab":
      return 'Add a new tab scenario: const tab = yield* newTab.open(<newTab>), then yield* tab.expectText("<selector>", "<text>").'
    case "Browser.Command":
      return 'Add a scenario for this shortcut: yield* keyboard.press(<command>), then yield* clipboard.expectText("<text>"), storage.expect, or a page check before and after it.'
    case "Browser.ContextMenu":
      return 'Add a scenario for this menu: yield* menu.choose(<menu>, { kind, selector }), then yield* clipboard.expectText("<text>"), storage.expect, or a page check before and after it.'
  }
  return `Run bun lapel inspect --target ${target} --id ${id} --json, then add a scenario that shows its result.`
}

export function lifecycleGuidance(
  kind: "lifecycle.persistence" | "lifecycle.refusal",
  node: Pick<Node, "type"> | undefined,
  target: TargetName,
) {
  const tab = node?.type === "Chrome.NewTab"
  const [page, open] = tab ? ["tab", "newTab.open(<newTab>)"] : ["popup", "popup.open(<popup>)"]
  if (kind === "lifecycle.refusal")
    return `After ${open}: const refusal = yield* ${page}.refuseWrites() or, for synced storage, ${page}.refuseWrites({ area: "sync" }). Then change something that is saved, yield* refusal.expectInjected() and check what the page shows.`
  const click =
    target === "firefox"
      ? `yield* ${page}.click("<selector>") with yield* ${page}.close() as the very next step`
      : `yield* ${page}.click("<selector>", { command, close: true })`
  return `Leave right after an edit: ${click}${tab ? ", or yield* tab.leave() right after typing" : ""}. Then yield* ${open} again and check the changed value with storage.expect or ${page}.expectText.`
}

const inputProblems: Record<InputProblem, (command: string) => string> = {
  unnamed: (command) =>
    `No click names this command. Add { command: ${command} } to the click that runs it.`,
  unchecked: () =>
    "Nothing is checked right after the named click. Check its result in the next step, before another input or navigation.",
  unchanged: () =>
    "The named click ran, but no check after it saw a change. Check something the command changes, from a state where it differs before the click.",
  incomparable: () =>
    "A check with contains can't be compared with an earlier one. Check the exact text before and after the click.",
  "no-earlier-check": () =>
    "The selector was first checked after the click, so nothing shows that it changed. Check the same selector between opening the page and the click.",
  "checked-before-opening": () =>
    "The earlier check of this selector came before the page was opened. Repeat it between opening the page and the click.",
  closed: () =>
    "The page closed with the click. Only a changed stored value can still show its result: use storage.expect.",
}
const automaticProblems: Record<AutomaticProblem, string> = {
  unchecked:
    "Nothing is checked between opening the page and the first input. Move the check of its result there.",
  "no-value":
    "The checks after opening the page read no value of its own. Use expectText or another value check, not only presence or a check of another page.",
}
const persistenceProblems: Record<PersistenceProblem, string> = {
  "not-left":
    "The page was edited but never left. Close, leave or reload it in the step right after the edit.",
  "left-later":
    "Another step came between the edit and leaving the page. Leave in the step right after the edit.",
  unchanged:
    "The page was left right after an edit, but no later check saw the change. Check the changed stored value, or the same selector before the edit and after opening the page again.",
}

interface Obstacle {
  readonly reason: "failed" | "blocked" | "skipped" | "uncredited"
  readonly scenario?: string
  readonly group: string
  readonly next?: string
}

/** What kept the cases that already aim at a gap from closing it. */
export function obstacle(
  { id, required }: { readonly id: string; readonly required?: string },
  node: Node | undefined,
  planned: readonly TestRef[],
  ran: readonly TestRef[],
  receipts: readonly GradedReceipt[],
): Obstacle | undefined {
  const lifecycle = required?.startsWith("lifecycle.")
  const covers = (test: TestRef) =>
    test.layer === "browser" && (lifecycle ? test.id === id : !!test.covers?.includes(id))
  const found: Obstacle[] = []
  for (const receipt of receipts) {
    if (receipt.layer !== "browser") continue
    const group = ran.filter((test) => test.id === receipt.id && test.layer === "browser")
    const complete = completeGroup(receipt, group)
    const blocked = complete && receipt.scenarios.every(({ status }) => status === "blocked")
    for (const [index, test] of group.entries()) {
      if (!covers(test)) continue
      const scenario = complete ? receipt.scenarios[index] : undefined
      const at = { group: test.id, ...(test.name && { scenario: test.name }) }
      if (!scenario) {
        // A lifecycle gap names no case, so a group without results says nothing about it.
        if (!lifecycle && (receipt.status === "failed" || receipt.status === "blocked"))
          found.push({ ...at, reason: receipt.status })
        continue
      }
      const { tried, problem } = attempt(id, required, node, currentSteps(scenario))
      // Any case can fail on this page. Only one that got as far as trying this is the one to fix.
      if (lifecycle && !tried && !blocked) continue
      if (scenario.status === "failed" || scenario.status === "blocked")
        found.push({ ...at, reason: scenario.status })
      else if (problem) found.push({ ...at, reason: "uncredited", next: problem })
    }
  }
  if (!lifecycle)
    for (const test of planned)
      if (covers(test) && !ran.includes(test))
        found.push({ group: test.id, ...(test.name && { scenario: test.name }), reason: "skipped" })
  for (const reason of ["failed", "blocked", "uncredited", "skipped"] as const) {
    const first = found.find((item) => item.reason === reason)
    if (first) return first
  }
}

/** How far a case got towards closing a gap, and what was missing. */
function attempt(
  id: string,
  required: string | undefined,
  node: Node | undefined,
  steps: Scenario["steps"],
): { readonly tried: boolean; readonly problem?: string | undefined } {
  if (required === "lifecycle.persistence") {
    const { evidence, problem } = followPersistence(id, steps)
    return { tried: !!evidence || !!problem, problem: problem && persistenceProblems[problem] }
  }
  if (required === "lifecycle.refusal") {
    const { evidence, problem } = followRefusal(id, steps)
    return {
      tried: !!evidence || !!problem,
      problem:
        problem &&
        'The page refused writes, but no write was confirmed. Make an edit that is saved, then yield* refusal.expectInjected(). For synced storage use refuseWrites({ area: "sync" }).',
    }
  }
  const kind = commandKind(node)
  if (kind === "popup.command" || kind === "newTab.command") {
    const { problem } = followInput(id, steps)
    return { tried: true, problem: problem && inputProblems[problem](table(id)) }
  }
  if (kind === "popup.automatic" || kind === "newTab.automatic") {
    const { problem } = followAutomatic(id, steps)
    return { tried: true, problem: problem && automaticProblems[problem] }
  }
  return { tried: true }
}
