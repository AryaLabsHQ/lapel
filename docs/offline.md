# Verify Chrome and Firefox offline

From the extension directory, run the following with Bun, a text `bun.lock` and a local Docker engine running Linux containers. Install the project's dependencies first. The Docker CLI needs BuildKit and a local Unix socket.

```sh
bun lapel verify --offline --json
bun lapel verify --offline --target firefox --json
bun lapel verify --offline --all --json
bun lapel verify --offline --changed --base HEAD --plan --json
bun lapel verify --offline --changed --base HEAD --json
```

The first command checks Chrome. Use the second for Firefox or the third for all declared targets. Safari needs a separate macOS environment. A base selects changes against a local Git revision. Planning skips Docker. Read the [verification report](verification.md) for the selected cases, browser version, evidence and production ZIP digest. A planned check alone gives no browser evidence.

## Prepare a browser and manage disk use

```sh
bun lapel browsers install --target firefox
bun lapel browsers list --json
bun lapel browsers prune
```

Install the pinned browser while you have network access. A project can still need a network connection to install dependencies during preparation. Once the job starts, browser traffic stays inside the disposable environment.

Preview unused images with `prune`. After checking the list, run `bun lapel browsers prune --yes` to remove eligible Lapel images. Lapel keeps current environments, images referenced by containers and images with unrelated tags. It also protects images built or requested in the last hour and the environments they depend on. This gives a run time to start a container after a build. Older unlabelled images, Docker's shared build cache and Playwright's host browser cache stay outside this cleanup.

## Upgrades and screenshots

Use a reviewed previous extension ZIP with a digest pinned in the [installed scenario](installed.md). For several previous versions, pass a directory containing one `<sha256>.zip` file per selected digest. Lapel copies only the requested matches. Without `--previous-zip`, Lapel reads `LAPEL_PREVIOUS_ZIP` if set. A path that fails the digest or file checks stops preparation.

```sh
bun lapel verify --offline --previous-zip ../releases/previous.zip --json
bun lapel verify --offline --artifacts test-results/first --json
bun lapel verify --offline --baselines tests/screenshots \
  --artifacts test-results/comparison --json
```

A screenshot operation records its digest even without `--artifacts`. To retain images, choose a new or empty directory under `test-results/`, under `.lapel/` or outside the extension directory. Use a fresh destination each time and avoid symbolic links. Writing PNGs alongside source files would change the revision being verified.

To request an additional diagnostic screenshot when an installed control step fails, add `--capture-failures` alongside `--artifacts`. A failed or closed browser may be unable to supply an image.

For comparisons, pass both `--baselines` and `--artifacts`. Keep the directories separate. Supply only reviewed PNG files named for your screenshot operations in the baseline directory. The coordinator checks the returned files against the receipts and repeats comparisons against its staged baselines before exporting. It never updates the references. Review a difference before changing a baseline. A failed scenario can still produce useful images. Treat screenshots as potentially sensitive.

## What runs where

Use trusted projects, Docker installations, packages and fixtures. The coordinator evaluates declarations, checks TypeScript when configured, builds the ZIP and handles Git selection on your machine. These operations retain your normal access. The runner does not sandbox untrusted projects.

- **Image preparation can use the network.** Docker installs the matching Bun version and browser, native display tools and frozen dependencies with install scripts disabled. The build context contains dependency fields from package manifests, lock metadata and the declared patch files. Docker can cache them locally. Keep these inputs free of credentials. Changes to them can require another download.
- **The browser job runs with networking disabled.** Lapel creates a disposable, non-root container with `--network none`, drops all Linux capabilities and sets `no-new-privileges`. It copies the verification source inventory, including local edits and referenced workspace files, plus the original manifests, lockfile and any selected ZIPs and screenshot references. It mounts no host checkout, browser profile or desktop. The browser uses a disposable profile and a private display for native input. Use declared fixture origins and synthetic responses for HTTP and HTTPS traffic.
- **The worker verifies independently.** It runs the standard `verify-runner` exchange and checks the source revision, toolchain, catalog, selected groups and rebuilt ZIP. The coordinator checks the returned evidence and removes the container even if a case fails. The three-minute exchange deadline starts after image preparation. Lapel never retries an interrupted action or falls back to desktop Chrome.

Use public npm dependencies with SHA-512 integrity entries, Bun workspace packages and regular files inside the lockfile root. For a local preview of `@lapeljs/core`, install the candidate with a `file:` dependency and regenerate the lockfile. Lapel stages its executing package in the offline job and compares its digest with the coordinator. Use a [prepared runner](verification.md#verify-on-prepared-runners) for authenticated registries, other local dependencies, custom install scripts or another environment.

## What invalidates a changed visual run

`bun lapel test --visual --changed` compares the extension with a successful [visual run](visual.md) using the same toolchain and offline dependencies. Lapel checks the original `bun.lock`, every workspace manifest listed in it, the root manifest and its declared patches, and all `tsconfig*.json` files beside the lockfile. Without a matching, readable dependency inventory it selects every installed group. A dependency change during the run invalidates the selection.

Lapel does not follow arbitrary TypeScript `extends` chains outside the staged files. Keep shared configs beside the lockfile or in the tracked extension sources. A config elsewhere can affect the host compiler without reaching Docker or invalidating a visual baseline.

Docker manages its own image and layer caches. Removing a container leaves cached dependencies available for later builds. An `unaffected` result skips Docker entirely, so it cannot detect a refreshed base image or browser environment. Run `bun lapel test --visual` without `--changed` after an environment change to collect new browser evidence.

## Diagnose preparation failures

Inspect the diagnostic's `field`. For `docker`, check the local Docker context. For `project`, check the lockfile, workspace paths and patches. For `image`, check package downloads and frozen installation. For `visuals`, check names, destinations and PNGs. If the host was forcibly stopped, inspect `docker ps -a --filter label=lapel.offline` and identify your own job before removing anything.
