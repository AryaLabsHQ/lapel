ARG ENGINE=chrome
ARG BUN_VERSION
FROM oven/bun:${BUN_VERSION}-debian AS chrome
WORKDIR /work
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
ARG PLAYWRIGHT_VERSION
RUN bun add --exact "playwright@${PLAYWRIGHT_VERSION}" \
    && bunx --bun playwright install --with-deps --no-shell chromium \
    && apt-get install -y --no-install-recommends xdotool xauth xvfb xclip git

FROM chrome AS firefox
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl xz-utils fonts-dejavu-core libdbus-glib-1-2 libgtk-3-0

# Pin the en-US Linux builds to the SHA512SUMS from each Mozilla release.
ARG TARGETARCH
ARG FIREFOX_VERSION
COPY tests/browser/firefox.sha512 /opt/
RUN set -eu; \
    case "$TARGETARCH" in \
      arm64) arch=aarch64 ;; \
      amd64) arch=x86_64 ;; \
      *) echo "Unsupported Firefox architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    archive="linux-$arch/en-US/firefox-$FIREFOX_VERSION.tar.xz"; \
    curl -fsS --retry 3 --create-dirs -o "$archive" \
      "https://archive.mozilla.org/pub/firefox/releases/$FIREFOX_VERSION/$archive"; \
    sha512sum --check --ignore-missing /opt/firefox.sha512; \
    tar -xJf "$archive" -C /opt; \
    rm "$archive"; \
    ln -s /opt/firefox/firefox /usr/local/bin/firefox; \
    firefox --version

# Run the public CLI against the workspace without mounting the host profile,
# original checkout, clipboard or display into the test container.
FROM ${ENGINE} AS native
WORKDIR /project
RUN chown bun:bun /project
USER bun
COPY --chown=bun:bun package.json bun.lock ./
COPY --chown=bun:bun packages/lapel/package.json packages/lapel/
# Bun links workspace executables only when their files exist during installation.
COPY --chown=bun:bun packages/lapel/src/cli/lapel.ts packages/lapel/src/cli/create-lapel.ts packages/lapel/src/cli/
COPY --chown=bun:bun examples/markdown-it/package.json examples/markdown-it/
COPY --chown=bun:bun examples/shortcut/package.json examples/shortcut/
RUN bun install --frozen-lockfile --ignore-scripts
COPY --chown=bun:bun . .

# The small standalone fixtures only need the browser image.
FROM chrome AS fixtures
