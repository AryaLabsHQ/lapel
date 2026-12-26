ARG BUN_VERSION
FROM oven/bun:${BUN_VERSION}-debian
WORKDIR /work
ARG PLAYWRIGHT_VERSION
RUN bun add --exact "playwright@${PLAYWRIGHT_VERSION}" \
    && bunx --bun playwright install --with-deps --no-shell chromium \
    && apt-get install -y --no-install-recommends xdotool xauth xvfb
