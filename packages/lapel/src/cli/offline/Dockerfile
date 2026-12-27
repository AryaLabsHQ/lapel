ARG BUN_VERSION
FROM oven/bun:${BUN_VERSION}-debian
WORKDIR /work
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
ARG PLAYWRIGHT_VERSION
RUN bun add --exact --ignore-scripts "playwright@${PLAYWRIGHT_VERSION}" \
    && bunx --bun playwright install --with-deps --no-shell chromium \
    && apt-get install -y --no-install-recommends unzip xdotool xauth xvfb xclip

WORKDIR /project
RUN mkdir /tmp/lapel-artifacts && chown bun:bun /project /tmp/lapel-artifacts
USER bun
COPY --chown=bun:bun . .
ARG PROJECT
RUN if [ -n "$PROJECT" ]; then set -- --filter "./$PROJECT"; fi; \
    bun install --frozen-lockfile --ignore-scripts "$@"
