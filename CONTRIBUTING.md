# Contributing to Lapel

Use the Bun version in `.bun-version` and Node 24. The site tests and build require the separate install in `site/`. Start from a clean checkout and keep the lockfile frozen unless the change needs a dependency update.

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run verify
```

Run `bun run format` to apply Bun formatting. The repository gate runs Effect TSRS, Bun lint, a read-only format check, local tests and `bun run docs:check`. The last step builds the site and validates the output. Stop the Blume dev server in this checkout first. Run `bun run typecheck` for the Effect-aware check alone. It uses the workspace’s pinned TSRS version through `effect-tsgo`. The install-time `prepare` script also patches the local `tsc`. For a TypeScript-only comparison, use `bun run tsrs --noEmit` or `bun check`. The workspace keeps TypeScript for the compiler API used by the signature tests and for checking extension projects.

Effect warnings fail the check. Lapel deliberately uses experimental and unstable Effect APIs, including Effect UI, so the checker skips those stability notices. Negative type fixtures in `*.types.ts` exercise missing services, mismatched errors and unconsumed Effects. They still run through the compiler with their `@ts-expect-error` assertions.

Run `bun run dev:docs` to preview the [site and guides](site/README.md).

## Prove the behavior

Run a single file with `bun test --timeout 60000 ./packages/lapel/test/cli/cli.test.ts`. This uses the same 60-second limit per test as `bun run test`. Some CLI cases build several extensions in separate processes. Keep deadlines for the behavior under test, such as worker shutdown, inside the test.

`bun run test` covers the framework, Markdown It example, release guards, package contents and site generator. Browser suites and the live site audit run separately.

Put a small regression case beside the contract it exercises. For public TypeScript changes, include an example that should typecheck and a negative example. Keep browser code free of Bun and filesystem imports. Explain new permissions through the binding that requires them.

Install the pinned browser with `bunx playwright install chromium` and run `bun run test:browser`. Use isolated profiles and fixture pages. For interaction or lifecycle changes, also run the relevant `test:runtime`, `test:installed` or `test:dev` script. The [Check workflow](.github/workflows/check.yml) supplies a disposable Linux display for native input. Never send test shortcuts to your desktop. See [browser support](docs/capabilities.md) for the limits of each target.

A passing plan proves selection. A passing browser test needs a running browser. Include the specific command, target and outcome in the pull request. Share sanitized fixtures and screenshots only. Read [SECURITY.md](SECURITY.md) before reporting sensitive issues.

## Send a change

The Check workflow runs `bun run verify` in the `check` job and exercises Chrome and Firefox in separate jobs on pull requests. Merging to `main` runs the publishing workflow, which can update the Tegami version PR or publish a reviewed package. The site deploys separately.

Use a conventional title such as `fix(cli): report missing Chrome installations`. Describe the behavior a contributor can reproduce and how the change affects existing extensions. Add a [Tegami note](docs/releases.md) for changes to the npm package. The release workflow manages versions, changelogs and the publish lock.

Contributions are distributed under the [MIT License](LICENSE).
