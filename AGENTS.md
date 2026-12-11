# AGENTS.md — hokago

Self-hosted media server (movies/TV/anime). `CLAUDE.md` (auto-loaded) holds the invariants and principles — it's the constitution now. There is no `docs/design.md` anymore; if a doc and the code disagree, **the code is right and the doc is wrong** — fix the doc.

## Commands

pnpm workspaces, Node >= 22, `packageManager: pnpm@11.13.1`. Run everything via `pnpm -r ...` or `pnpm --filter @hokago/<pkg>`.

- `pnpm -r typecheck` — verification gate, alongside `pnpm -r build`. There is **no lint script and no general test suite** — don't invent a project-wide test runner. Subtle logic gets `node --import tsx --test` suites (no framework), each run in CI alongside typecheck/build: `@hokago/ffmpeg` (playback decision engine), `@hokago/api` (scope guard, watch-progress no-regress), `@hokago/jellyfin` (ids, DTO mapping), `@hokago/web` (download range/quota logic).
- `pnpm -r build`
- `pnpm --filter @hokago/db generate` — Prisma client (required, output is gitignored)
- `pnpm --filter @hokago/contract generate` — zod schemas → `generated/openapi.json` + `generated/schema.d.ts`
- `pnpm --filter @hokago/fonts build` — subsets @fontsource fonts into `packages/fonts/vendor/` (gitignored)
- `pnpm --filter @hokago/db migrate:dev|migrate:deploy|studio`
- `pnpm --filter @hokago/scanner scan <path>` — run the scan→NFO→art pipeline directly (host-side; same pipeline the worker runs as jobs)
- `pnpm --filter @hokago/scanner seed:anime [path] [name]` — scan + inline provider resolution (AniList→MAL chain, no queues); creates bare SERIES items for empty folders so they resolve real metadata/art via providers. `--retry-missing` re-runs only items with no `ExternalId` (fast; use after rate-limit backoff).
- `pnpm --filter @hokago/providers search` — ad-hoc provider search script
- Host-side maintenance CLI (`scan`, `seed:anime`, episode-title repair) runs via tsx and **does** spawn ffmpeg on the host — one-off tooling, never part of the serving runtime.

### Dev loop (api + worker run in containers; web runs on the host)

- First run (and every fresh clone): `cp example.env .env` — the compose base hard-requires it (`env_file: .env`, missing file = compose error). It's gitignored; nothing personal in it by default.
- `pnpm dev:web` — the **only** host-side dev process: Vite dev server on :5173 with HMR, proxying API paths + `/ws` to `HOKAGO_API_ORIGIN` (default `http://localhost:3000`, the container API).
- `pnpm docker:dev` — dev overlay (`compose.build.yml` + `compose.dev.yml`): builds the image locally (never pulls), binds `apps/api/src` + `apps/worker/src` + `apps/jellyfin/src` into the containers and runs them under `tsx watch` — **hot reload, no rebuild for app-source changes**. (src-only mounts: the image keeps its own `node_modules` — pnpm symlinks are absolute to the build root.) The build overlay exists because the base compose is image-only — a pure drop-in template.
- `pnpm docker:dev:rebuild` — after contract/schema/`packages/*` changes: rebuilds images + re-creates the dev containers (their `dist/`/generated output is baked into the image).
- `pnpm docker:up` — prod compose, no overlays: postgres, valkey, API (`hokago`, :3000) and worker (`hokago-worker`) **from the published GHCR image** (`ghcr.io/rishabhroyy/hokago`, tag `HOKAGO_VERSION` default `latest` — edit the compose line or set it in `.env`). The API serves the built SPA itself (`HOKAGO_WEB_ROOT=/app/web`, Immich-style) — there is **no nginx and no :8080**; prod web = `http://localhost:3000`. No proxy prefixes to keep in sync with the vite dev proxy.
- `pnpm docker:rebuild` — local image build (`compose.build.yml` overlay) + force-recreate; the same image the dev loop uses.
- `pnpm docker:build` — just the local image build, no up.
- `pnpm docker:logs [svc]` · `pnpm docker:ps` · `pnpm docker:down` — logs / status / full teardown (postgres data lives in bind mounts, survives `down`). Both compose variants share service names, so these work either way.
- Hardware accel: Intel/AMD is **zero-config** — `/dev/dri` is mounted unconditionally on both app services (no host GPU = empty dir, detection falls back to CPU). NVIDIA needs the host's `nvidia-container-toolkit` + the commented-out `gpus: all` line uncommented on both services. `HOKAGO_HWACCEL=auto` (default) detects whatever it can see; broken/absent GPU falls back to CPU.

## Codegen is mandatory, and order matters

`packages/db/generated/`, `packages/contract/generated/`, and `packages/fonts/vendor/` are all gitignored. Every package `exports` map resolves to `./dist/*.js` (with `.js`-suffixed subpath exports), so:

1. Run the three codegen steps above, then `pnpm -r build`, **before** `typecheck` or dev of any dependent app — typecheck resolves imports against `dist/` and will fail spuriously otherwise. (The container image does its own codegen in `node-builder`, so this host-side requirement is only for the web dev server and host CLI scripts.)
2. NodeNext module resolution: **all relative imports must carry `.js` extensions** in source.

## Dev workflow

Everything runs in containers **except the web app in dev**. `pnpm docker:dev` starts postgres, valkey, the API (`hokago`, :3000) and the worker (`hokago-worker`) with hot-reloading source mounts; the web dev server runs on the host (`pnpm dev:web`, :5173, Vite HMR) and proxies to the container API. ffmpeg — playback transcodes and every worker job — runs only inside containers, never on the host.

- **Web changes** → just edit; Vite HMR picks it up. No rebuild, no container.
- **API/worker source changes** → `pnpm docker:dev` (tsx watch restarts in the container, seconds). `packages/*` changes → `pnpm docker:dev:rebuild` (their `dist/` is baked into the image).
- **Contract/schema changes** → two steps: host-side codegen + build for the web dev server and host CLI scripts (`pnpm --filter @hokago/contract generate`, `pnpm --filter @hokago/db generate`, then `pnpm -r build`), **and** `pnpm docker:dev:rebuild` for the containers. The Dockerfile's `node-builder` stage re-runs all codegen inside the image (`rm -rf` of generated dirs first — deterministic; host artifacts never leak in).
- **Prod** (`pnpm docker:up`) = the same `hokago` container serving the baked-in SPA at `HOKAGO_WEB_ROOT=/app/web` (catch-all in `apps/api/src/web-routes.ts` sets the COOP/COEP headers JASSUB needs; registered last so API routes always win). Only `apps/web/vite.config.ts` (dev) enumerates API proxy prefixes.
- Port `:3000` on the host must be free — a stray host-side API/worker will EADDRINUSE the container API. No host API/worker dev processes exist anymore.
- The API container boots with `prisma migrate deploy` (idempotent — fresh postgres works). Healthchecks gate startup ordering (`postgres`/`valkey` healthy before the API; API healthy before worker/web); `init: true` + `exec` give signals a clean path to node. `restart: unless-stopped` survives reboots.
- `/config` bind-mounts into `./data/config`; media roots are mounted per-service (see `docker-compose.yml`). Containers get `HOKAGO_CONFIG_DIR=/config` — without it the API silently uses an overlay dir and every artwork/font 404s. Legacy rows in the DB carry host-absolute paths; `resolveConfigFilePath` in `apps/api/src/config.ts` falls back to the config dir by basename, so they keep working in containers.
- `.env` is **required** (both app services load it via `env_file: .env`; compose hard-errors without it) and holds the path/secret vars the compose interpolates and injects (`MEDIA_MOVIES_PATH`/`MEDIA_TV_PATH`/`MEDIA_ANIME_PATH`, `HOKAGO_CONFIG_DIR`, `POSTGRES_PASSWORD`, `HOKAGO_JWT_SECRET`, `HOKAGO_TRUST_PROXY`, ...); the app reads `DATABASE_URL`/`VALKEY_URL` from the environment. `example.env` ships prefilled defaults, so `cp example.env .env` alone runs everything.
- `HOKAGO_COEP=credentialless` flips the COEP fallback (default `require-corp`) in the vite dev server.
- Transcode concurrency is capped per-API-process by `HOKAGO_MAX_TRANSCODES` (default 4); busy slots return 503 and clients retry. Idle sessions (no heartbeat 5 min) are reaped on a 60s sweep plus a boot sweep when the API starts.
- HLS segment length for the TRANSCODE tier is `HLS_SEGMENT_SECONDS` (`packages/ffmpeg/src/device-profile.ts`, 4s — mirrored as a literal in `apps/web/src/WatchPage.tsx` since it's Node-only, keep both in sync). It's the floor on start/seek-restart latency: a session's first segment can't exist until ffmpeg has encoded that many seconds of source, so this is the one knob that moves "how long until playback starts" for every TRANSCODE session regardless of hardware. Software (no hwaccel) encode speed itself is `HOKAGO_TRANSCODE_PRESET` (default `veryfast`, any libx264/libx265 preset name) — lower it on a weak CPU box; hardware encoders (vaapi/qsv/nvenc) ignore it, they have their own quality knobs.
- Scan parallelism: the scan walk probes files and ingests leaves with bounded pools (`PROBE_CONCURRENCY`/`INGEST_CONCURRENCY` in `packages/scanner/src/constants.ts`, default 8). Worker-side caps: `HOKAGO_FFMPEG_SPAWNS` (default 12 — global cap on live ffmpeg children across all artwork/trickplay jobs; without it a big trickplay wave can OOM the box and the SIGKILLed decodes read as file failures), `HOKAGO_ARTWORK_CONCURRENCY` (default 8, bounds ffmpeg), `HOKAGO_TRICKPLAY_CONCURRENCY` (default 8 — cheap since the per-tile rewrite, bounds parallel sheet jobs) with `HOKAGO_TRICKPLAY_TILE_CONCURRENCY` (default 4 — per-job tile fan-out; worst-case spawns = jobs × tiles, lower it for slow software decodes like 10-bit HEVC) and `HOKAGO_SCAN_CONCURRENCY` (default 2, parallel libraries).
- Metadata failure accounting: only **deterministic** failures (404, bad response, unmatched query) increment the per-item poison counter; **transient** ones (429, 5xx, network blips — `isTransientError` in `apps/worker/src/index.ts`) complete silently and are re-driven by the periodic metadata sweep (`HOKAGO_METADATA_SWEEP_MS`, default 30 min), so a degraded provider can't park a library for hours.
- Renames follow the content: ingest matches files by path, then inode (same-fs `mv`), then content-hash theft of a vanished twin row (`partialHash` = size + first/last 1MiB, so cp+rm and cross-device moves keep their item — streams, artwork, ExternalIds, watch state). Series identity transfers across a rename (ExternalIds + the derived franchise link move from the old series row to the new one before the old row is pruned); MOVIE titles refresh to the current parse.

## Architecture (own: where things live)

- `apps/api` — Fastify + WS, auth, playback decision engine (3 tiers: DIRECT_PLAY → REMUX copy-to-fragmented-MP4 for codec-compatible non-mp4, e.g. HEVC mkv → TRANSCODE HLS), admin backend (`/admin-api` + `/admin/queues`). The admin console UI lives in the web app at `/admin` (`apps/web/src/admin/`); there is no server-rendered admin page anymore.
- `apps/worker` — BullMQ consumer; **owns all ffmpeg**. Jobs: scan, parse, resolve, probe, fonts, art, segments, transcode.
- `apps/jellyfin` — Jellyfin-compatible layer for Infuse; stateless, talks only to the API (see "Native viewing" below).
- `apps/web` — React 19 + Vite + Tailwind v4 + vidstack + JASSUB. Single hardcoded design in `apps/web/tailwind.config.ts` + `src/app.css`, dark-only (`index.html` hardcodes `class="dark"`). No theme system, no tokens contract.
- `packages/metadata` — **interfaces only** (license firewall). No provider data/code in the core repo, ever. AGPL/non-commercial adapters live in `packages-optional/` (never vendored, runtime-fetched).
- `packages/scanner` — evidence-based pipeline. Parser registry lives in `packages/scanner/src/parsers/` (anitomy for ANIME, scene regexes for GENERAL), noisy-OR confidence in `evidence.ts`. Known limitation (deferred): container-level confidence isn't computed yet, only leaves. **Show-scoped movies parent to the SERIES, not the root** (Bunny Girl Senpai shape): runtime outliers inside season dirs, `Movies/`-style subfolders, and loose files in a show folder all become MOVIE children of the series (anchor rule in `ingest.ts`) and render under the series detail's "Movies" section — only folders with no anchoring show become root-level movies. Scan re-runs are gated: files whose size+mtime match their stored row skip the partial-hash and stream re-derivation but still re-derive classification, so a plain rescan heals re-classifications. Unchanged files are re-probed only when the stored probe is untrustworthy — failed/empty probe, or an mp4/mov with zero subtitle tracks (the mov_text→TX3G backfill) — so a settled library still scans with zero ffprobes. Scan progress is reported per committed directory via `onScanProgress` → BullMQ job progress → the admin Libraries table.
- `packages/providers` — keyless providers (TVmaze, AniList, Jikan) + match gate in `match.ts`: normalized exact equality, falling back to ordered-subsequence containment (short folder name vs fuller provider title, e.g. "Frieren" → "Frieren: Beyond Journey's End"), guarded by min query length + year ±1.
- Detail-page descriptive fields (overview, originalTitle, rating 0–10, genres, studio) flow provider → `MetadataMatch` → `fillDescriptiveFields` (only when unset) → `MediaItemDetail` contract → DetailView. Tagline intentionally absent (no keyless provider exposes one). Manual "fix match" (`GET /metadata/search` + `POST /media-items/{id}/metadata-match` in `apps/api/src/metadata-routes.ts`, UI on the detail view): the pin writes the ExternalId + PROVIDER_MATCH evidence and enqueues the item's resolve job; a pinned/prior identity is never re-contested on title alone — `resolveMetadataStep` accepts the entry matching the held providerId even when `findAcceptedMatch` rejects it (providers revalidate `existingProviderId` by exact id lookup, so a rename can't miss the pin).

## Build order (was §19 of docs/design.md; that file is gone)

Work top to bottom; don't skip ahead. Ordering principle: build the thing that always works first, then layer the thing that needs the internet on top.

- **Done:** Step 0 license firewall (`packages/metadata` interfaces only) · Step 1 foundations (schema, contract, ffmpeg image, font subsets, compose) · Step 2 local-first scan pipeline (scan → group → NFO → embedded tags/art → generated art, run via `pnpm --filter @hokago/scanner scan <path>`, not yet job-queued) · Step 3 job infrastructure (reconciler, idempotency, checkpointing, graceful shutdown, admin console UI in the web app) · Step 4 parser registry + evidence engine + resolution + collections (parser profiles in `packages/scanner/src/parsers/`, noisy-OR confidence in `packages/scanner/src/evidence.ts`, `resolveMetadataStep` in `apps/worker`, `IdMapping.episodeOffset` + `Collection`/`CollectionEntry` in the schema) · Step 6 keyless network providers (TVmaze, AniList/Jikan, MAL — BullMQ queues + per-provider limiters in `apps/worker`) · Step 7 playback decision engine + HLS · Step 8 player (vidstack + JASSUB + fonts + track switching + COOP/COEP) · Step 9 auth, profiles, watch state, continue-watching + WS layer · dark mode (replaces the cut theming step) · REMUX tier (copy remux to fragmented MP4 for HEVC/h264 mkv — Chrome.s VideoToolbox decodes HEVC natively, so no re-encode; MSE.s HEVC gap is the reason this bypasses HLS entirely; the residual CPU transcode is the HDR/PGS/weird-codec path) · trickplay (sprite-sheet scrubber previews — 320x180/10s, 5x5 tiles, `/config/cache/trickplay/{fileId}/`, hash-gated regeneration via `Trickplay.sourceHash`; per-tile keyframe seeks, not whole-window decodes) · **hwaccel** (VAAPI/QSV/NVENC — compile-time support + userspace drivers in the image, `/dev/dri` mounted unconditionally so Intel/AMD is zero-config; NVIDIA = host toolkit + uncommented `gpus: all`, boot detection + fail-soft CPU fallback in `packages/ffmpeg/src/hwaccel.ts`, read-only status tile at `/admin-api/hwaccel` in the admin dashboard) · first-run setup wizard (admin account + libraries) · **release pipeline** (drop-in image-based compose template, `compose.build.yml` local-build overlay, `HOKAGO_JWT_SECRET` hard gate, version baked from the git tag into `/health` + admin sidebar, multi-arch CI/CD in `.github/workflows/`).
- **Next:** probe + fonts + subtitles + artwork store (eager font extraction, `.mks`, `fonts/`, PGS flagging) → segments (intro/outro skip) → watch parties → PUID/PGID (wizard step) → confirm the Jellyfin layer against a real Infuse (see Native viewing below). Chromecast: **never**. There are no hokago native apps (dropped 2026-12): the browser is the only first-party client.

## Releases & the published image

- **`docker-compose.yml` is a drop-in template**: it pulls `ghcr.io/rishabhroyy/hokago:${HOKAGO_VERSION:-latest}`, has **no build blocks** (local builds go through the `compose.build.yml` overlay), and its only personalizations are path env vars — config, three media roots, ports. It loads all config from `.env` (`env_file:` — a missing file is a hard compose error), so hosters customize by copying `example.env` → `.env` and editing plain `KEY=value` lines; the personal values (`MEDIA_*_PATH`, `HOKAGO_CONFIG_DIR`, `POSTGRES_PASSWORD`) are unset-by-default interpolation (no `${VAR:-default}`) so a hand-rolled `.env` missing them fails loudly. Library roots in the wizard are the FIXED container paths `/media/movies`, `/media/tv`, `/media/anime` that the mounts bind.
- **Signing secret needs zero setup**: unset `HOKAGO_JWT_SECRET` → the API generates a random secret on first boot and persists it in `server_settings` (immich-style); `HOKAGO_JWT_SECRET` env only overrides it (pin it for multi-replica deployments). No known published default ever ships.
- **Version flows tag → image → health**: CI injects `HOKAGO_VERSION` (the `v*` git tag) as a Docker build arg, the runtime image exports it as the `HOKAGO_VERSION` env, and `/health` + the admin dashboard sidebar report it. `/health` is unauthenticated on purpose — the offline web app probes it to detect reconnection. Host-side dev runs report `dev`.
- **Publishing**: `git tag v0.1.0 && git push origin v0.1.0` → `.github/workflows/release.yml` builds amd64 (hwaccel) + arm64 (CPU-only) on native runners with per-arch gha layer caching, pushes the per-arch tags plus a merged multi-arch `v0.1.0` + `latest` manifest. `latest` always moves with the newest tag. First publish: package visibility must be set to public in the ghcr package settings.

## Offline downloads (browser)

There are no native apps; `native/` and `packages/native-bridge` are gone. Downloads live in the browser's **OPFS**:
- `apps/web/src/opfs*` + `download-logic.ts`: a dedicated worker writes with `createSyncAccessHandle()`, in Range chunks (resumable across reloads), refreshing the 15-min access token as it goes. Cancel / `QuotaExceededError` delete the partial file. Size is checked against `navigator.storage.estimate()` before starting; `persist()` is requested on the first download.
- Browsers register a `WEB` `Device` via a stable `hokago_client_key` in localStorage (`apps/web/src/device.ts`), since `Download.deviceId` is required.
- Only browser-playable files are offered. "original" only for mp4/mov + h264-class video + aac/mp3/opus, otherwise the transcode variant (1080p default, 720p to save space; the last pick is remembered).
- **One player.** `WatchPage` plays this browser's saved copy of a file (`getFile()` → object URL; text subs as VTT tracks, ASS + fonts into JASSUB from OPFS) from any Play button — online only when it looks at least as good as the stream would (`savedBeatsStream`: "original", or the source/the viewer's stream cap isn't taller than the copy). The quality menu lists "Downloaded" next to the stream qualities; switching either way restarts at the current position (`startPositionMs` on `/playback/start`). Online it still starts a real session with `local: true` → method `LOCAL` (no bytes served, heartbeats as usual); offline it has no session and queues progress. Not inside a watch party.
- **Download UI** lives in `ui/DownloadButtons.tsx` (title pill for movies, per-episode icon, "Download season"; one glyph for every state) on top of `useDownloadState()` in `downloads.ts`. Posters of downloaded things get a badge. Downloads view groups episodes under their show (`/downloads/show/:id`).
- **Offline mode** looks like online mode (think a music app's offline library): home, libraries and search render the last data they got (`browse-api.ts` keeps it in the `hokago-offline-data` cache), tiles of things not on this device grey out and sort last, and home gets a "Downloaded" rail first. Titles with something downloaded keep a detail snapshot, so their pages open; undownloaded episodes are dimmed there. Posters come from `hokago-artwork` (downloads, kept) or `hokago-artwork-seen` (the SW's newest 600). Sign-out (`forgetDownloads`) syncs queued offline progress, then removes every download from the device, and clears the browse data and seen posters; the last profile is remembered for offline boots.
- Offline app shell: hand-written service worker (`apps/web/sw/sw.js`, precache list filled in at build). Cached responses **re-emit COOP/COEP** or JASSUB breaks offline. It never caches API or media responses; artwork only falls back to the page-filled `hokago-artwork` cache.
- iOS: Safari evicts site storage after 7 days *without opening the site*. A dismissible Add-to-Home-Screen prompt (`navigator.standalone`) explains the trade-off, and it never blocks a download. OPFS + SW need a secure context: on plain-http LAN installs, downloads hide themselves.
- Offline watch progress queues in localStorage and flushes to `/watch-state/sync` on reconnect.

## Native viewing: the Jellyfin layer (Infuse)

Native viewing = **Infuse** pointed at a Jellyfin-compatible layer, `apps/jellyfin` (compose service `hokago-jellyfin`, port 8096). Rules:
- **Stateless translator, API client only.** It talks to the main API through `@hokago/contract/client` and **never** imports `@hokago/db`, BullMQ/Valkey, or reads `/config` or media. It has no `env_file` (never sees DB password/JWT secret). In-memory caches only; crash-only.
- **The API treats it as untrusted.** It logs in via `POST /auth/jellyfin/login` (Jellyfin user = hokago profile: `alice` → first profile, `alice/Kids` → that profile) and gets a `Session` with `scope: "jellyfin"` + `profileId`. These sessions never expire, never rotate (`/auth/refresh` refuses them), and are never admin. They end when revoked from the account's sessions list, on a password change, or on re-login from the same Jellyfin DeviceId, which is required. The layer rate-limits logins per client IP itself (`HOKAGO_JELLYFIN_LOGIN_RATE_LIMIT`) and redacts `api_key` from its logs. Access JWTs come from `POST /auth/jellyfin/token`.
- **Default-deny scope guard** (`apps/api/src/scope-guard.ts`, global preHandler): **both reads and writes are allowlists**. Reads are exactly the routes the layer calls (libraries, `/catalog/*`, direct stream, subtitle tracks, artwork). **Writes are exactly four**: playback start/heartbeat/stop and `POST /watch-state/:mediaItemId`. Any `profileId` in a request must equal the token's profile. Any new route is denied until added here deliberately, and tests check both lists against the real route table.
- Scoped `/playback/start` always records a DIRECT_PLAY `PlaybackSession` (#14) and never runs the decision engine or ffmpeg. Bytes are piped through the layer from the API's direct stream with Range.
- Separate per-session rate limit (`HOKAGO_JELLYFIN_RATE_LIMIT`). API 429/5xx becomes 503 + `Retry-After` from the layer; there's also an in-flight cap. Overload slows Jellyfin only.
- The `/catalog/*` endpoints (items, latest, resume, next-up) exist for the layer and are paginated server-side; the web can use them too.
- Unknown Jellyfin routes are 404'd and counted at `GET /hokago/status` on the layer: check it after real Infuse use to see what Infuse wants next.
- **Watch-state no-regress rule** (`apps/api/src/watch-progress.ts`, all clients): implicit progress (heartbeat/stop/offline sync) never un-finishes a watched item or rewinds it. Only an explicit mark-unwatched does.
- Env: `HOKAGO_JELLYFIN_PORT`, `HOKAGO_JELLYFIN_SECRET` (lets the API trust the layer's forwarded client IP for login rate limiting), `HOKAGO_API_URL`, and the caps in `example.env`.

Infuse setup: add a Jellyfin server at `http://<host>:8096` and log in as `user` or `user/Profile` with the account password.

## Backup & restore

- `pnpm backup` (or `./scripts/backup.sh [outdir]`) — host-side snapshot of postgres (pg_dump inside the postgres container, no host client) + the whole config dir (artwork/fonts/avatars/downloads) into `./data/backups/` (or the given dir). Restore story below.
- The API additionally snapshots the DB to `/config/db-backups/pre-migrate-<ts>.sql.gz` **before every `prisma migrate deploy`** at container boot (empty dumps — fresh DB — are deleted; 14 days kept), so any migration is reversible in-place.

### Restore

```sh
# 1. stop the app so nothing writes during the restore
docker compose stop hokago hokago-worker
# 2. DB — drop, recreate, load the dump
docker compose exec -T postgres psql -U hokago -d postgres -c 'DROP DATABASE IF EXISTS hokago WITH (FORCE)'
docker compose exec -T postgres psql -U hokago -d postgres -c 'CREATE DATABASE hokago OWNER hokago'
gunzip -c data/backups/hokago-db-<stamp>.sql.gz | docker compose exec -T postgres psql -U hokago -d hokago
# 3. config dir — wipe and unpack (bind mount is ./data/config by default)
rm -rf ./data/config && tar -xzf data/backups/hokago-config-<stamp>.tar.gz -C ./data
# 4. bring it back; the API re-runs migrate deploy (idempotent, no-op on a restored schema)
docker compose start hokago hokago-worker
```

## Gotchas

- API/worker/web run in containers. `pnpm docker:dev` recreates the dev containers; `pnpm docker:dev:rebuild` rebuilds images first (contract/schema/`packages/*` changes — their `dist/`/generated output is baked in). A running container never sees source edits outside the mounted `src/` dirs.
- `:3000` is the container API (and the prod web origin). If anything host-side claims it, the API container crash-loops on EADDRINUSE (logs show it as a startup failure). Vice versa: the containers claim `:3000`, and `:5173` belongs to the web dev server.
- The web dev server and host CLI scripts import package `dist/` output — after a contract/schema change you must run the host codegen + build (see Dev workflow) or the web app fails typecheck/dev with stale types.
- Never drop `HOKAGO_CONFIG_DIR=/config` from the compose env — the API/worker silently fall back to an overlay dir and every artwork/font/avatar 404s while playback still works. Same for download artifacts (`/config/downloads/<id>`). Both services probe the config dir at boot: a usable dir logs `config dir: <path>`, a broken one logs a loud warning naming exactly what will 404.
- Behind a reverse proxy (nginx/caddy)? Set `HOKAGO_TRUST_PROXY` — `true` (trust every hop, leftmost `X-Forwarded-For` entry), a hop count (`1`/`2`), or a comma-separated proxy IP list — so login/setup rate limiting sees real client IPs (Cloudflare's `CF-Connecting-IP` is always honored, no config needed). Forward WebSocket `Upgrade` headers for watch parties; keep `Range` + COOP/COEP headers for streaming.
- `hokago` is always lowercase — code, UI, packages, commits.
- Conventional commits (`feat:`/`fix:`/...), small one-concern commits (see `git log`).
- Model changes: update `packages/db/prisma/schema.prisma` and call it out in the commit. Don't redesign the schema silently.
- No third-party fonts/artwork links ever emitted to the browser — everything must be served from our own origin (JASSUB's COOP/COEP depends on it).
