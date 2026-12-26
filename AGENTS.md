# Lapel

- Build MV3 extensions for Chrome and Firefox desktop with Bun and Effect. Declare shared resources through `lapel/browser`. Keep extension authoring Effect-only. Keep Bun APIs and filesystem paths out of browser bundles.
- Use the Bun version in `.bun-version` and install with `bun install --frozen-lockfile`. Run `bun run check` and `bun run test:browser` before landing a change. Use isolated profiles and fixture pages. Never send test keystrokes to the user's desktop.
- Keep declaration/setup synchronous, charge permissions to reachable bindings, and validate both ends of messaging. Never retry an ambiguous side effect.
- Use conventional commit messages and PR titles. Codex reviews PRs when available. Include behavioral tests for public contracts and browser proof for lifecycle changes.
- Repository checks build local artifacts only. Keep packages private and releases separate from merges.
