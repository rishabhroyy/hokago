# hokago — one build, three entrypoints (api + worker + web).
#
# The worker "owns all ffmpeg" — the binary is built once here and lives in
# every stage of this image, not a separate Dockerfile.
#
# Base: Ubuntu noble (24.04). Debian bookworm/trixie don't ship the Intel
# userspace VAAPI driver (intel-media-va-driver) or oneVPL (libvpl) — they're
# Ubuntu-universe amd64 packages. Node comes from the official tarball in the
# runtime stage; the node-builder stage keeps the official node image.

# Build-time release version (git tag, e.g. v0.1.0). Injected by CI; the
# runtime stage exports it as HOKAGO_VERSION so /health and the admin UI can
# report what's actually running. Dev/local builds default to "dev".
ARG HOKAGO_VERSION=dev

# ── Stage: ffmpeg-builder — CPU + hardware accel (vaapi/qsv/nvenc) ──
# --enable-chromaprint is non-negotiable. hwaccel support is gated on
# TARGETARCH=amd64 (the x86 stack: libva/oneVPL/nv-codec-headers); arm64
# builds stay CPU-only — detection at boot then falls back to CPU, which is
# the always-works floor. The GPU itself is only reachable when the operator
# uncomments the devices/gpus block in docker-compose.yml to mount /dev/dri
# (or the nvidia runtime) — absent that grant, detection finds no device and
# the pipeline stays CPU.
FROM ubuntu:noble AS ffmpeg-builder
ARG TARGETARCH

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential cmake pkg-config yasm nasm git ca-certificates \
      libssl-dev autoconf automake libtool wget curl gnupg \
      libva-dev libdrm-dev \
      # meson/ninja build dav1d. clang compiles ffmpeg's CUDA filters
      # (scale_cuda, overlay_cuda); none of the three reach the runtime image.
      meson ninja-build clang \
    && if [ "$TARGETARCH" = "amd64" ]; then \
         apt-get install -y --no-install-recommends libvpl-dev; \
       fi \
    && rm -rf /var/lib/apt/lists/*

# NPP (NVIDIA Performance Primitives) — backs ffmpeg's scale_npp filter, the
# on-GPU scaler the full-GPU nvenc transcode path requires. Ships only in the
# NVIDIA CUDA apt repo (not Ubuntu), and only amd64 (arm64 stays CPU-only).
# Pinned to CUDA 12.9 — the last toolkit that supports Pascal-class GPUs
# (Quadro P620 et al.; CUDA 13 dropped pre-Turing architectures and removed
# the non-_Ctx NPP API that ffmpeg n7.1's npp filters call). NVIDIA's own
# guidance for pre-Turing hardware: stay on 12.9 (driver floor r525).
# libnpp-dev pulls the runtime libnpp-12-9 too, so the .so symlinks resolve at
# link time; cuda-cudart-dev supplies the CUDA runtime headers (npp.h includes
# <cuda_runtime.h>) that the configure probe needs to even compile; and
# cuda-crt ships the crt/ headers (host_config.h, host_defines.h) that
# cuda_runtime.h includes unconditionally — split out of cuda-cudart-dev since
# CUDA 12.5 and NOT a dependency of it, so without it the libnpp probe dies on
# "crt/host_config.h: No such file or directory" and configure reports
# "ERROR: libnpp not found". cuda-driver-dev ships stubs/libcuda.so; the NPP
# shared libs don't currently DT_NEEDED libcuda.so.1 (verified), but the stub
# symlink keeps the linker able to resolve it if a point release adds the
# dependency. The resulting ffmpeg links NPP dynamically — the runtime stage
# installs libnpp-12-9 + cuda-cudart-12-9 so it resolves there.
RUN if [ "$TARGETARCH" = "amd64" ]; then \
      curl -fsSL -o /tmp/cuda-keyring.deb \
        https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb \
      && dpkg -i /tmp/cuda-keyring.deb \
      && apt-get update \
      && apt-get install -y --no-install-recommends libnpp-dev-12-9 cuda-cudart-dev-12-9 cuda-crt-12-9 cuda-driver-dev-12-9 \
      && ln -sf libcuda.so /usr/local/cuda-12.9/targets/x86_64-linux/lib/stubs/libcuda.so.1 \
      && rm -rf /var/lib/apt/lists/*; \
    fi

WORKDIR /build

# libchromaprint — static, no bundled fpcalc (that needs ffmpeg; circular, skip it)
RUN git clone --depth 1 --branch v1.5.1 https://github.com/acoustid/chromaprint.git \
    && cmake -S chromaprint -B chromaprint/build \
         -DCMAKE_BUILD_TYPE=Release \
         -DBUILD_SHARED_LIBS=OFF \
         -DBUILD_TOOLS=OFF \
         -DBUILD_TESTS=OFF \
    && cmake --build chromaprint/build -j"$(nproc)" \
    && cmake --install chromaprint/build

# codec libs ffmpeg links against
RUN git clone --depth 1 --branch stable https://code.videolan.org/videolan/x264.git \
    && cd x264 && ./configure --enable-static --enable-pic --disable-opencl \
    && make -j"$(nproc)" && make install

RUN git clone --depth 1 --branch 4.1 https://bitbucket.org/multicoreware/x265_git.git \
    && cmake -S x265_git/source -B x265_git/build \
         -DCMAKE_BUILD_TYPE=Release -DENABLE_SHARED=OFF \
    && cmake --build x265_git/build -j"$(nproc)" \
    && cmake --install x265_git/build

RUN git clone --depth 1 --branch v1.14.1 https://github.com/webmproject/libvpx.git \
    && cd libvpx && ./configure --enable-static --disable-shared --disable-examples \
         --disable-unit-tests --enable-pic \
    && make -j"$(nproc)" && make install

RUN git clone --depth 1 --branch v1.5.2 https://github.com/xiph/opus.git \
    && cd opus \
    # autogen.sh runs dnn/download_model.sh, which pulls the DRED model (156M)
    # from media.xiph.org — regularly down/blocked, kills clean builds. The
    # model only feeds DRED decode + tests nothing here runs: stub the script
    # so autogen skips the download and the static lib builds identically.
    && printf '#!/bin/sh\nexit 0\n' > dnn/download_model.sh \
    && ./autogen.sh && ./configure --enable-static --disable-shared \
    && make -j"$(nproc)" && make install

# zimg — backs the zscale filter, load-bearing for HDR->SDR tone-mapping.
RUN git clone --depth 1 --branch release-3.0.6 https://github.com/sekrit-twc/zimg.git \
    && cd zimg && ./autogen.sh && ./configure --enable-static --disable-shared \
    && make -j"$(nproc)" && make install

# dav1d — AV1 decoding. ffmpeg's own AV1 decoder only works with GPU support.
RUN git clone --depth 1 --branch 1.5.1 https://code.videolan.org/videolan/dav1d.git \
    && meson setup dav1d/build dav1d --buildtype=release --default-library=static --libdir=lib \
         -Denable_tools=false -Denable_tests=false \
    && ninja -C dav1d/build install

# nv-codec-headers — the NVIDIA encoder/decoder API headers (not packaged in
# Ubuntu). Header-only; ffmpeg links the driver's .so's at runtime via the
# nvidia-container-toolkit, so nothing extra is needed at runtime.
RUN if [ "$TARGETARCH" = "amd64" ]; then \
      git clone --depth 1 --branch sdk/12.2 https://github.com/FFmpeg/nv-codec-headers.git \
      && cd nv-codec-headers && make install; \
    fi

# ffmpeg itself — CPU always works; vaapi/qsv/nvenc are compile-time support
# that the runtime stage's driver libs + the compose device grant make usable.
# rkmpp is intentionally absent (no Rockchip target yet).
RUN git clone --depth 1 --branch n7.1 https://github.com/FFmpeg/FFmpeg.git ffmpeg \
    && cd ffmpeg && PKG_CONFIG_PATH=/usr/local/lib/pkgconfig ./configure \
         --pkg-config-flags="--static" \
         --extra-libs="-lpthread -lm -lstdc++ -ldl -lrt" \
         --enable-gpl \
         --enable-version3 \
         --enable-static \
         --disable-shared \
         --disable-doc \
         --disable-debug \
         --enable-chromaprint \
         --enable-libx264 \
         --enable-libx265 \
         --enable-libvpx \
         --enable-libopus \
         --enable-libzimg \
         --enable-libdav1d \
          $(if [ "$TARGETARCH" = "amd64" ]; then \
            # qsv needs no own flag since FFmpeg 7 — the qsv encoders build in via
            # --enable-vaapi + --enable-libvpl (libvpl runtime dispatch).
            # libnpp sits in ffmpeg's HWACCEL_LIBRARY_NONFREE_LIST, so the full-GPU
            # nvenc fallback (scale_npp, used when scale_cuda fails its startup
            # check) requires --enable-nonfree too.
            echo "--enable-vaapi --enable-libvpl --enable-nvenc --enable-ffnvcodec --enable-cuda-llvm --enable-libnpp \
                  --extra-cflags=-I/usr/local/cuda-12.9/targets/x86_64-linux/include \
                  --extra-ldflags=-L/usr/local/cuda-12.9/targets/x86_64-linux/lib \
                  --extra-ldflags=-L/usr/local/cuda-12.9/targets/x86_64-linux/lib/stubs \
                  --enable-nonfree"; \
          fi) \
    && make -j"$(nproc)" && make install

# ── Stage: node-builder — pnpm workspace build ──
FROM node:22-bookworm-slim AS node-builder

RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable
WORKDIR /repo

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps

# pnpm-lock.yaml wasn't copied into the image before, so a real
# --frozen-lockfile install was impossible and every release build silently
# resolved fresh dependency versions from each package.json's caret range —
# unreproducible, and how a routine upstream fastify/@types patch broke the
# v0.3.4 image build with zero code changes on our side. Copy the lockfile in
# and install from it like every other build in this repo does.
RUN pnpm install --frozen-lockfile

# Codegen is deterministic: generated dirs are gitignored and come along in the
# COPY above (host artifacts, e.g. the macOS query engine). prisma generate does
# not clean its output, so stale engines would be shipped. Wipe before regenerating.
RUN rm -rf packages/db/generated packages/contract/generated packages/fonts/vendor \
    && pnpm --filter @hokago/contract generate \
    && pnpm --filter @hokago/db generate \
    && pnpm --filter @hokago/fonts build \
    && pnpm -r build

# ── Stage: runtime — one container for API + SPA (web routes served by the
# API itself via HOKAGO_WEB_ROOT; nginx removed — no proxy config to drift).
# Ubuntu base so the Intel/AMD VAAPI userspace drivers are apt-installable
# (intel-media-va-driver / mesa-va-drivers / libvpl2 don't exist in Debian);
# node comes from the official tarball (no official ubuntu node image). ──
FROM ubuntu:noble AS runtime
ARG TARGETARCH
# Keep in step with the node:22 images the node-builder stage uses.
ARG NODE_VERSION=22.23.2
ARG HOKAGO_VERSION
ENV HOKAGO_VERSION=${HOKAGO_VERSION}

RUN apt-get update && apt-get install -y --no-install-recommends \
      openssl ca-certificates curl xz-utils gnupg \
      # hwaccel user-space drivers: libva + iHD (Intel) / radeonsi (AMD) for
      # vaapi/qsv, libvpl2 for the qsv dispatcher. nvenc needs no package —
      # the nvidia-container-toolkit mounts the driver .so's at container
      # start. x86-only packages are gated on TARGETARCH (arm64 = CPU).
      libva2 libva-drm2 mesa-va-drivers \
      # ani-cli internet acquisition (worker): aria2/curl are download
      # backends ani-cli may prefer, fzf is its (non-interactive here — -S)
      # menu dep, python3+pip install yt-dlp below, and mpv satisfies ani-cli's
      # unconditional startup player check (even in --download mode).
      aria2 python3 python3-pip fzf mpv \
    && if [ "$TARGETARCH" = "amd64" ]; then \
         apt-get install -y --no-install-recommends libvpl2 intel-media-va-driver \
         # NPP runtime libs for the full-GPU nvenc transcode path (scale_npp) —
         # the ffmpeg-builder linked libnpp dynamically, so the image must ship
         # the .so.12 files + their cudart dependency or every hw transcode
         # fails to load libnppig.so.12 at startup. Version must match the
         # ffmpeg-builder's CUDA 12.9 pin.
         && curl -fsSL -o /tmp/cuda-keyring.deb \
              https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb \
         && dpkg -i /tmp/cuda-keyring.deb \
         && apt-get update \
         && apt-get install -y --no-install-recommends libnpp-12-9 cuda-cudart-12-9 \
         # NVIDIA's postinst runs ldconfig but never registers the CUDA lib dir
         # in ld.so.conf.d — add it ourselves so libnppig.so.12 resolves.
         && echo "/usr/local/cuda-12.9/targets/x86_64-linux/lib" > /etc/ld.so.conf.d/cuda-12-9.conf \
         && ldconfig \
         && rm -rf /var/lib/apt/lists/*; \
       fi \
    # postgresql-client matching the postgres:17 compose image — Ubuntu
    # noble's own client is 16 and pg_dump hard-aborts on a server version
    # mismatch (the API's pre-migration snapshot depends on it). From the
    # official PGDG apt repo; keep in step with docker-compose.yml.
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
         https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    && . /etc/os-release \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client-17 \
    # nodejs.org names its tarballs linux-x64/linux-arm64, not amd64/arm64
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-$(case ${TARGETARCH} in amd64) echo x64;; *) echo ${TARGETARCH};; esac).tar.xz" -o /tmp/node.tar.xz \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node.tar.xz \
    # yt-dlp (pinned) + ani-cli (pinned commit) for the worker's internet
    # acquisition. A pinned build fails loudly if the source ever moves.
    # --break-system-packages: Ubuntu noble's python3-pip refuses installs
    # into the system interpreter (PEP 668). Safe here — this image has one
    # Python consumer (ani-cli) and no other pip-managed packages to conflict.
    && python3 -m pip install --no-cache-dir --break-system-packages "yt-dlp==2026.8.19" \
    && curl -fsSL -o /usr/local/bin/ani-cli \
         "https://raw.githubusercontent.com/pystardust/ani-cli/92e9d796d23aef3ae94b52852f9c992e2bce4fe3/ani-cli" \
    && chmod +x /usr/local/bin/ani-cli \
    # curl-impersonate (mimics real browser TLS/JA3 fingerprints): the pinned
    # ani-cli commit above already probes PATH for curl_chrome116/curl_ff117
    # ahead of plain curl (its own fix for sites that Cloudflare-block a bare
    # curl handshake) — it just needs the binary to exist. Prebuilt release,
    # no BoringSSL build step.
    && curl -fsSL -o /tmp/curl-impersonate.tar.gz \
         "https://github.com/lwthiker/curl-impersonate/releases/download/v0.6.1/curl-impersonate-v0.6.1.$(case ${TARGETARCH} in amd64) echo x86_64-linux-gnu;; *) echo aarch64-linux-gnu;; esac).tar.gz" \
    && tar -xzf /tmp/curl-impersonate.tar.gz -C /usr/local/bin \
    && chmod +x /usr/local/bin/curl_* /usr/local/bin/curl-impersonate-* \
    && rm /tmp/curl-impersonate.tar.gz \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable
COPY --from=ffmpeg-builder /usr/local/bin/ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg-builder /usr/local/bin/ffprobe /usr/local/bin/ffprobe

WORKDIR /repo
COPY --from=node-builder /repo /repo
COPY --from=node-builder /repo/apps/web/dist /app/web

# entrypoint chosen per service via `command:` in docker-compose.yml (same
# image, different entrypoint — hokago runs apps/api, hokago-worker runs apps/worker,
# hokago-jellyfin runs apps/jellyfin; every apps/* is built in node-builder)
EXPOSE 3000 8096
CMD ["node", "apps/api/dist/index.js"]