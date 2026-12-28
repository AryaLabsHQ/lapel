# Release Lapel

The public npm package `@lapeljs/core` contains the runtime, browser bindings, testing tools and both CLI commands. The workspace root and examples are private npm workspaces. Only the core package ships. Only versions below 1.0.0 are approved.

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
2. Review the version, package contents and changelog. Run `gh workflow run check.yml --ref tegami/version-packages` on the version branch to exercise the Chrome and Firefox suites. Merge after the [Check workflow](../.github/workflows/check.yml) passes.
3. On the next push to `main`, Tegami publishes the reviewed version through npm trusted publishing when no notes remain. Verify `npm view @lapeljs/core version` and create a fresh project with the [starter](../README.md#start-a-project).

Allow GitHub Actions to create pull requests for this repository. Configure the existing package on npm to trust `AryaLabsHQ/lapel` and `publish.yml` with direct publishing enabled. The first successful publish validates the trust. The job uses GitHub's short-lived identity token. Do not add an npm token. Keep provenance disabled while the repository is private. When the repository becomes public, enable provenance and verify it on the next release.

The workflow checks the branch. The npm trust covers the workflow filename across the repository. Before granting additional writers access, restrict publishing to a GitHub environment limited to `main` and add the environment name to the npm trust.

If publishing fails, hold new release notes until the previous version appears on npm. Otherwise the next version PR could replace the pending lock. Check the Actions log, npm version and GitHub release before rerunning Publish on `main`.
