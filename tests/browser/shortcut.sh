#!/bin/sh
set -eu

# Always dispatch native keys inside a new, disposable display.
if [ "$(uname -s)" = Linux ]; then
  exec xvfb-run -a env LAPEL_XVFB=1 bun tests/browser/shortcut.ts
fi

# Only the Dockerfile is sent to the builder. Mount the two inputs read-only at runtime.
image=$(docker build -q \
  --build-arg BUN_VERSION="$(bun -p 'require("./package.json").packageManager.split("@")[1]')" \
  --build-arg PLAYWRIGHT_VERSION="$(bun -p 'require("playwright/package.json").version')" \
  - < tests/browser/Dockerfile)
exec docker run --rm --init --network none --shm-size 512m \
  -v "$PWD/tests/browser:/work/tests/browser:ro" \
  -v "$PWD/examples/shortcut/dist:/work/examples/shortcut/dist:ro" \
  "$image" sh tests/browser/shortcut.sh
