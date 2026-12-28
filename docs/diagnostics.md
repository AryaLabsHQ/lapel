# Diagnose a failing Lapel test

Start with the receipt for the failed resource and layer. `failedCases` counts from one, in registration order for the selected target. When the runner can identify the case, `failures` adds a matching entry. For example, a popup label that wraps onto a second line can produce this entry.

```json
{
  "case": 2,
  "file": "tests/Panel.browser.ts",
  "line": 42,
  "category": "mismatch",
  "step": "popup.control",
  "stepIndex": 5,
  "control": "expectSingleLine",
  "locator": "role",
  "measurement": { "kind": "lines", "expected": 1, "actual": 2 },
  "rerun": "bun lapel test --target chrome --id Panel --layer browser --offline --json"
}
```

Open line 42 in the registered source file. If the operation came from a separate helper, Lapel may omit the line. Use the second scenario in the receipt to find its fifth operation. Here the control was found by role. Inspect the available width, text wrapping and any preview settings in effect at that point. Width and height measurements are rounded CSS pixels. For horizontal overflow, `expected` is the available client width and `actual` is the scroll width.

Run `rerun` from the extension directory. This repeats the matching resource and layer, including browser groups that declare that resource in `covers`. To repeat the original `--id` selection, use `focus.id` from the report. For a local screenshot at the failing control, add `--capture-failures --artifacts test-results/debug` with a fresh destination. If you used a custom entry, add that entry after `test`. Preserve any [installed test prerequisites](installed.md), including `LAPEL_PREVIOUS_ZIP` for an upgrade. A blocked scenario needs its runner or session setup resolved before a retry. Check a stale receipt against the current revision before acting on it.

A `missing-coverage` failure means a control named a command that the scenario omitted from `covers`. Add the command reference to the scenario’s `covers` array and rerun. Lapel rejects the request before dispatching the input.

A case that completes all its steps can still fail an assertion. Check `missingOutcome` for the first resource that lacks proof. For a [command](journeys.md), look for a named input followed by a changed result.

For `duplicate-screenshot`, choose a new name across the entire run. For `screenshot-limit`, check the [image limits](visual.md#compare-later-runs). A comparison mismatch keeps the actual dimensions and pixel counts on the failed scenario’s last step under `visual`.

## Local Effect cases

For local assertions, follow `file` and `line` when present. Lapel reports a line only when the exception stack identifies the registered file. A known Effect UI assertion can also include its method, such as `toHaveText`. For `effect`, inspect the typed failure path. For `defect`, look for a throw or unexpected failure. A missing or ambiguous locator calls for checking how many elements match the rendered view.

For a custom element that receives a boolean `checked` property before the browser sets its ARIA state, use a property locator with an Effect UI scene or play.

```ts
import { expectChecked } from "@lapeljs/core/testing"
import { Locator } from "effect/ui/testing"

const toggle = Locator.attr("id", "debug")
scene.expect(expectChecked(toggle, false)).toExist()
```

Omitting the second argument matches `true`. A missing property matches neither state. This checks the rendered property. Use an installed browser test to check accessibility after the element upgrades.

## What leaves the worker

Failure entries retain public registration metadata, bounded measurements and known operation or assertion names. Treat resource IDs and test filenames as public. Use synthetic names for fixtures. The entries omit raw selectors, accessible names, assertion arguments, exception text, stack traces, absolute paths and archive locations. When a registered source filename cannot be represented safely, the entry points to `lapel.tests.ts` and omits the line.
