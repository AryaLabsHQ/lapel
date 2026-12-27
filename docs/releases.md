# Release Lapel

The public npm package `@lapeljs/core` contains the runtime, browser bindings, testing tools and both CLI commands. The GitHub repository, workspace root and examples stay private. Only versions below 1.0.0 are approved.

## Prepare a change

For a change that affects the package, add a file under `.tegami/` named `YYYY-MM-DD-<short-random-id>.md`. Choose a patch or minor bump and describe what the user can now do.

```text
---
packages:
  "npm:@lapeljs/core": patch
---

### Inspect permissions for a shortcut

Run `bun lapel inspect` to see which bindings require access to the active tab.
```

Tegami generates the version, changelog and publish lock. Leave those files to the release PR. Run `bun test tests/release-guard.test.ts` to check package selection and version limits in disposable workspaces.

## Review and publish

1. After a merge to `main`, [Publish](../.github/workflows/publish.yml) runs the checks and Tegami opens or updates `tegami/version-packages` when notes are pending.
2. Review the version, package contents and changelog. If GitHub skips the bot-created PR checks, run the [Check workflow](../.github/workflows/check.yml) on the version branch. Merge only after verification.
3. On the next push to `main`, Tegami publishes the reviewed version through npm trusted publishing when no notes remain. Verify `npm view @lapeljs/core version` and create a fresh project with the [starter](../README.md#start-a-project).

The npm publisher is scoped to `AryaLabsHQ/lapel` and `publish.yml`. The job uses GitHub's short-lived identity token. Do not add an npm token. Leave provenance disabled while the repository is private.

If a run fails, check the Actions log, npm version and GitHub release before rerunning Publish on `main`. Never approve a staged placeholder as a substitute for the workflow.
