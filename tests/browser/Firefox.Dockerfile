ARG BUN_VERSION=1.5.0
FROM oven/bun:${BUN_VERSION}-debian
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl xz-utils git fonts-dejavu-core libasound2 libdbus-glib-1-2 libgtk-3-0 \
    xauth xclip xdotool xvfb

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

WORKDIR /work
RUN chown bun:bun /work
USER bun
COPY --chown=bun:bun . .
RUN bun install --frozen-lockfile
