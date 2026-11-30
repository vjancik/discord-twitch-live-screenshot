FROM oven/bun:1.4.5-slim AS base
WORKDIR /usr/src/app

# Download the embedded ffmpeg binary in an isolated stage so the toolchain used
# to fetch it (curl/unzip) never lands in the final image.
FROM base AS download_dependencies
ARG TARGETARCH
# Pinned ffmpeg release build from https://ffmpeg.martin-riedl.de (per-binary zip
# + .sha256). Download paths carry a per-arch build id, so bump all three
# together; resolve new ids from the redirect at
#   https://ffmpeg.martin-riedl.de/redirect/latest/linux/<arch>/release/ffmpeg.zip
ARG FFMPEG_VERSION=9.1
ARG FFMPEG_BUILD_AMD64=1795205506
ARG FFMPEG_BUILD_ARM64=1795204341

RUN --mount=type=cache,id=apt-cache-$TARGETARCH,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-lib-$TARGETARCH,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip \
    && mkdir -p ./bin

# Statically-linked single binary (no shared-lib deps), so it runs on the slim
# base as-is. The cache is keyed by version + build id so a bump always fetches
# fresh, and the archive is verified against its published sha256 before use.
RUN --mount=type=cache,id=ffmpeg-$FFMPEG_VERSION-$FFMPEG_BUILD_AMD64-$FFMPEG_BUILD_ARM64-$TARGETARCH,target=/cache \
    set -eu; \
    case "$TARGETARCH" in \
        amd64) build="$FFMPEG_BUILD_AMD64" ;; \
        arm64) build="$FFMPEG_BUILD_ARM64" ;; \
        *) echo "Unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    url="https://ffmpeg.martin-riedl.de/download/linux/$TARGETARCH/${build}_$FFMPEG_VERSION/ffmpeg.zip"; \
    if [ ! -s /cache/ffmpeg ]; then \
        curl -fsSL --retry 3 --retry-delay 2 -o /tmp/ffmpeg.zip "$url"; \
        expected=$(curl -fsSL --retry 3 --retry-delay 2 "$url.sha256" | awk '{print $1; exit}'); \
        [ -n "$expected" ] || { echo "no checksum for $url" >&2; exit 1; }; \
        echo "$expected  /tmp/ffmpeg.zip" | sha256sum -c -; \
        unzip -q -o /tmp/ffmpeg.zip ffmpeg -d /tmp/ffmpeg-x; \
        mv /tmp/ffmpeg-x/ffmpeg /cache/ffmpeg; \
        rm -rf /tmp/ffmpeg.zip /tmp/ffmpeg-x; \
    fi; \
    cp /cache/ffmpeg ./bin/ffmpeg; \
    chmod 755 ./bin/ffmpeg; \
    ./bin/ffmpeg -hide_banner -version | head -1

# Install production dependencies in isolation so devDependencies stay out of the
# final image (and the install layer caches independently of the source).
FROM base AS install
ARG TARGETARCH
RUN mkdir -p /temp/prod
COPY package.json bun.lock /temp/prod/
RUN --mount=type=cache,id=bun-$TARGETARCH,target=/root/.bun/install/cache \
    cd /temp/prod && bun install --frozen-lockfile --production

FROM base AS release
ARG TARGETARCH
# The static ffmpeg validates HTTPS (Twitch's playlist/segment hosts) against a
# CA bundle, which the slim base does not ship. Without it, ffmpeg fails with
# "certificate verify failed". ca-certificates installs the trust store.
RUN --mount=type=cache,id=apt-cache-$TARGETARCH,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-lib-$TARGETARCH,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# The static ffmpeg bundles its own OpenSSL, whose compiled-in cert path is its
# build prefix (/home/ffmpegBuild/tool/openssl), not Debian's. Point it at the
# installed bundle explicitly; OpenSSL reads SSL_CERT_FILE. Without this, TLS
# verification fails even with the bundle present.
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt

# Place the embedded ffmpeg on a PATH dir owned by the runtime user. With ffmpeg
# on PATH, the app's default ffmpegPath of "ffmpeg" resolves it — no FFMPEG_PATH
# override needed.
RUN mkdir -p /home/bun/.local/bin
COPY --from=download_dependencies /usr/src/app/bin/ffmpeg /home/bun/.local/bin/ffmpeg
RUN chown -R bun:bun /home/bun/.local

COPY --from=install /temp/prod/node_modules node_modules
COPY src ./src
COPY package.json tsconfig.json ./

ENV NODE_ENV=production
ENV PATH="/home/bun/.local/bin:${PATH}"

USER bun
ENTRYPOINT [ "bun" ]
CMD [ "run", "start" ]
