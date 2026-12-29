---

name: lapel
description: Build, change and verify Manifest V3 extensions with Effect and @lapeljs/core. Use for Lapel actions, browser permissions, popup or worker behavior, and CLI diagnostics.
---

# Lapel

Work from the extension directory with the project's installed CLI. Use `bun lapel --help` to see which commands this version provides. For a new extension, use `bunx --package @lapeljs/core create-lapel <directory>` in a new or empty destination, then run `bun install` there.

## Find the contract

- Run `bun lapel api --json`. Read `version`, `effectVersion` and `symbols[].symbol`. Look up the exact name with `bun lapel api <symbol> --json` for the import, signature, hosts, permissions, example and test helpers. Prefer these to remembered APIs.
- Run `bun lapel doctor --json` for static prerequisites. Check the capability you need even if `ok` is true. Pass the same `--target` throughout the project commands. Chrome is the default.
- Only evaluate trusted projects. Planning imports local code with process privileges. Get resource IDs and test registrations from `bun lapel inspect --json`. Run `bun lapel explain <id> --json` and follow the bindings to the handler. Check unresolved references in source.

## Change and check

1. Run `bun lapel check --changed --json` before and after editing. Compare permissions, host patterns and `contentMatches`. Treat a new broad pattern or `broadAccess` reason as an access change to report. Keep declarations synchronous, put side effects inside Effects and validate both ends of a message.
2. Run the project's typecheck. Select a registered case with `bun lapel test --id <id> --layer <layer> --json`. Use disposable profiles, synthetic data and isolated input. A lost reply can follow a successful write. Inspect state before trying again.
3. Preview `bun lapel verify --smart --plan --json`, then remove `--plan` to run it. Use `--base <ref>` to include earlier commits. For a Chrome release with installation scenarios, use `bun lapel verify --offline --clean --json` with local Docker. For multiple targets, use `bun lapel verify --all --clean --json` on prepared runners. Never combine `--all` and `--offline`.
4. To produce a ZIP, run `bun lapel zip --json` for the verified target. Compare its `sha256` against `artifact.sha256` in that target’s report. The filename includes only a short digest.
5. Report the target, revision, selected scope, observed outcomes and remaining gaps. Separate simulations, installation and browser interactions. Keep stale, blocked and unverified results visible. A successful plan alone proves no behavior.
