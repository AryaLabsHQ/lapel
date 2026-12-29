# Lapel

- Build desktop MV3 extensions for Chrome, Firefox and Safari with Bun and Effect. Declare shared resources through `@lapeljs/core/browser`. Keep extension authoring Effect-only. Keep Bun APIs and filesystem paths out of browser bundles.
- Check [Safari target limits](docs/tooling.md#build-for-safari-on-macos) before changing shared bindings. Exercise the separate `examples/shortcut/safari.ts` entry with `--target safari`. A successful build gives no evidence of an installed extension.
- Use the Bun version in `.bun-version` and Node 24. Run both `bun install --frozen-lockfile` and `bun install --cwd site --frozen-lockfile`. Stop the local Blume dev server in this checkout before verifying. Run `bun run verify` and `bun run test:browser` before landing a change. Use isolated profiles and fixture pages. Never send test keystrokes to the user's desktop.
- Keep declaration/setup synchronous, charge permissions to reachable bindings, and validate both ends of messaging. Never retry an ambiguous side effect.
- Use conventional commit messages and PR titles. Codex reviews PRs when available. Include behavioral tests for public contracts and browser proof for lifecycle changes.
- Only `@lapeljs/core` is published to npm. Never change repository visibility without explicit permission. Keep the workspace root and examples private on npm. Add user-facing release notes under `.tegami/` for package changes. Tegami owns the changelog and publish lock. See [Releases](docs/releases.md).
- Stay on `0.x`. Moving to version 1 or higher requires Saatvik’s explicit approval.
