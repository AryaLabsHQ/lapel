ARG BUN_VERSION
FROM oven/bun:${BUN_VERSION}-debian AS chrome
WORKDIR /work
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
ARG PLAYWRIGHT_VERSION
RUN bun add --exact "playwright@${PLAYWRIGHT_VERSION}" \
    && bunx --bun playwright install --with-deps --no-shell chromium \
    && apt-get install -y --no-install-recommends xdotool xauth xvfb xclip git

# Run the public CLI against the workspace without mounting the host profile,
# original checkout, clipboard or display into the test container.
FROM chrome AS native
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
