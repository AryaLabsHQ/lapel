# The pinned browser environment for one offline target. It depends only on the
# build arguments and the files beside it, never on a project.
ARG ENGINE=chrome
ARG BUN_VERSION

FROM oven/bun:${BUN_VERSION}-debian AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends unzip xdotool xauth xvfb xclip

FROM base AS chrome
WORKDIR /work
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
ARG PLAYWRIGHT_VERSION
RUN bun add --exact --ignore-scripts "playwright@${PLAYWRIGHT_VERSION}" \
    && bunx --bun playwright install --with-deps --no-shell chromium

FROM base AS firefox
RUN apt-get install -y --no-install-recommends \
    ca-certificates curl xz-utils fonts-dejavu-core libasound2 libdbus-glib-1-2 libgtk-3-0 libx11-xcb1
ARG TARGETARCH
ARG FIREFOX_VERSION
COPY firefox.sha512 /opt/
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
    if LD_LIBRARY_PATH=/opt/firefox ldd /opt/firefox/libxul.so | grep "not found"; then exit 1; fi; \
    firefox --version

FROM ${ENGINE} AS environment
WORKDIR /project
RUN mkdir /tmp/lapel-artifacts && chown bun:bun /project /tmp/lapel-artifacts
USER bun
