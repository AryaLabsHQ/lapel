# Lapel website

Use Bun 1.5.0 and Node 24. Run these commands from the repository root. The site has a separate lockfile to keep Blume and Three.js out of extension builds.

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run dev:docs
```

Open the address Blume prints. Try the Docs floppy on the home page, then search for WXT to find the Markdown It port.

## Edit a guide

Edit the Markdown under [docs](../docs), the [quickstart](overview.md) or the [Markdown It port](../examples/markdown-it/PORTING.md). Run `bun run --cwd site generate` to refresh these sources while the dev server runs. Both dev and build generate them on startup. Blume watches the generated files in `site/content`. Edits there disappear the next time the generator runs.

[guides.ts](guides.ts) groups the guides in the sidebar. New guides appear under **More guides** until you assign them a chapter. Put a short introduction in [descriptions.ts](descriptions.ts). Blume displays it above the article and in search results. Use relative links between guides. References to files that readers need a checkout to open appear as paths.

[reference.ts](reference.ts) builds the API pages from the same catalog as `bun lapel api --json` and reads the commands and flags from CLI help. Update those sources when the public API changes.

## Change the computer

[Studio.astro](studio/Studio.astro) renders the welcome window and links as HTML. Two transparent WebP images stand in for the case and disks until WebGL takes over. Both views use the camera in [projection.js](studio/projection.js). If you change the model or camera, install Chromium and regenerate the images against the local preview.

```sh
bunx playwright install --no-shell chromium
bun run --cwd site stills http://127.0.0.1:4321/
```

Check a narrow phone and a desktop with scripts delayed. The welcome window should stay on the glass. As startup finishes, the computer turns to face you. Grabbing it interrupts the turn. With reduced motion enabled, the computer stays at its original angle.

## Check the production build

Stop the dev server for this checkout before running a full build. Blume's isolated build omits the sitemap and agent files.

```sh
bun test --timeout 60000 ./site
bun run docs:check
bun run --cwd site wrangler dev --local
```

Use `bun run build:docs` for a build alone. `bun run docs:check` builds the site and runs the checks. The checks compare the rendered pages with the sources, follow local links and fragments, and verify the machine-readable files. The static Worker serves `site/dist` at the domain root. Test an unknown path for a 404 and a trailing slash for a redirect to the canonical page.

PageGraph checks the rendered HTML during `docs:check`, including the custom homepage. Blume generates the sitemap, social cards and article metadata. The homepage shares the [site identity](identity.ts) and supplies its own structured data.

After deploying, run `bun run --cwd site live:check` to check how the public site serves the homepage, guides, API and CLI. This makes HTTP requests to production, so it runs separately from the local checks.

Start at `/llms.txt` for a guide index. Append `.md` to a page path for Markdown, or use `/llms-full.txt` for the complete text. The versioned symbol catalog is at `/api.json`.

The sample [popup](public/tempo-popup.png) and [article](public/tempo-essay.png) come from a single Tempo run on Chrome 161.0.8219.4. Both ReadEssay and ChangePace passed on development build `22203c6416a05e64725d1c982a5f0761af3df8be73561a9c47fba98dc4eb3ff2`. To refresh them, run `bun lapel verify --offline --artifacts .lapel/site --capture-failures --json` from a complete starter with a fresh artifact directory. Check both image hashes against the receipt and update the browser version and digest together.
