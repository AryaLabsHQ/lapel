# Check a development environment

Run `doctor` before starting a browser or diagnosing a [verification](verification.md) failure. It defaults to `extension.ts` in the current directory and the Chrome target.

```sh
bun lapel doctor
bun lapel doctor examples/markdown-it/extension.ts --target firefox --json
bun lapel doctor examples/shortcut/safari.ts --target safari
```

Doctor reads local package metadata and compiler settings and looks for executables. It never evaluates the extension or its tests, launches tools, contacts Docker, or downloads browsers. It cannot tell which targets the extension declares. Use `bun lapel inspect` in a trusted project to check that.

## Decide what to run

With `--json`, read the single JSON object on stdout. A completed report has `mode: "static"`. Exit zero and `ok: true` mean the required project checks passed. A missing optional tool can still prevent a particular test. For example, a missing Chrome binary can leave `capabilities.plan` true and `capabilities.local` false.

Each item in `checks` has a `status`, `required` flag and `message`. For a problem, read `next` for the remedy. Use the check name and status for branching. The statuses are `present`, `missing`, `incompatible`, `unverified` and `unsupported`.

| Capability  | What a true value tells you                                                                                                                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan`      | The entry is readable, Bun meets the 1.5.0 baseline, the installed Lapel version matches this CLI and Effect satisfies its peer range.                                      |
| `typecheck` | The planning prerequisites, adjacent strict TypeScript settings and local compiler were detected. Only verification checks which files TypeScript includes.                 |
| `local`     | Required checks passed and the target browser executable or SafariDriver was found. The actual launch checks browser compatibility and access.                              |
| `native`    | Local checks passed and the host meets the [isolated input prerequisites](browser-tests.md#keep-native-input-isolated). SafariDriver cannot trigger extension actions.      |
| `offline`   | Required checks passed for Chrome and a Docker CLI and regular `bun.lock` were found. [Offline verification](offline.md) checks the local engine and frozen project inputs. |

Without an adjacent `tsconfig.json`, verification skips typechecking. With one, doctor requires local TypeScript and checks `strict` and `exactOptionalPropertyTypes`. An explicit `strictNullChecks: false` is incompatible. If inherited settings matter, doctor reports `unverified`. Review the effective settings with `tsc --showConfig` in a trusted project.

Doctor omits local paths, environment values and source excerpts from its report. Bun can print startup errors from the current directory's configuration to stderr before Lapel runs. To diagnose a malformed configuration, invoke an installed CLI from a trusted directory and pass the entry path explicitly. Keep stderr separate from the JSON report.
