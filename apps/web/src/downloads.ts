/**
 * Browser downloads, end to end:
 *
 *   POST /downloads (owned by this browser's Device row) → poll until the
 *   server's artifact is READY → storage check → the OPFS worker pulls each
 *   artifact file in resumable HTTP Range chunks → the offline manifest gets
 *   an entry and the title plays with no server.
 *
 * A job in flight is persisted (localStorage `hokago_pending_downloads`) so a
 * reload or a closed tab resumes it: resumePendingDownloads() at boot picks
 * every pending job back up, and the worker continues from the bytes already
 * on disk. Live progress for the UI comes from useDownloadActivity().
 */
import { useSyncExternalStore } from "react";
import type { EpisodeCard } from "@hokago/contract/browse";
import type { DownloadArtifactManifest, DownloadInfo } from "@hokago/contract/downloads";
import { api, storeDeviceId } from "./api-client";
import { fetchMediaItemDetail, keepDetailOffline, pruneDetailSnapshots, type MediaItemDetail } from "./browse-api";
import { BROWSER_DEVICE_PROFILE } from "./device-profile";
import { ensureDeviceRegistered } from "./device";
import {
  qualityOptions,
  quotaMessage,
  quotaShortfall,
  variantFor,
  type DownloadQuality,
} from "./download-logic";
import { maybeShowInstallPrompt } from "./install-prompt";
import {
  artworkOf,
  cacheArtwork,
  clearOfflineEntries,
  flushWatchSync,
  offlineEntries,
  pruneArtwork,
  recordOfflineEntry,
  removeOfflineEntry,
  type OfflineEntry,
  type OfflineSubtitle,
} from "./offline";
import { listLocal, opfsSupported, removeAllFiles, removeFiles, requestPersistence, saveFiles, storageEstimate, type FileSpec } from "./opfs";

export type { DownloadQuality };

/** OPFS + workers + a secure context. Plain-http LAN installs don't get downloads (browsers gate OPFS on https/localhost). */
export function canDownload(): boolean {
  return opfsSupported();
}

// ── live activity (UI store) ────────────────────────────────────────────────

export interface DownloadActivity {
  downloadId: string;
  mediaItemId: string;
  mediaFileId: string;
  phase: "building" | "saving" | "error";
  received: number;
  total: number;
  error?: string;
}

let activity: Record<string, DownloadActivity> = {};
const subscribers = new Set<() => void>();

function setActivity(id: string, next: DownloadActivity | null): void {
  const copy = { ...activity };
  if (next) copy[id] = next;
  else delete copy[id];
  activity = copy;
  for (const s of subscribers) s();
}

function patchActivity(id: string, patch: Partial<DownloadActivity>): void {
  const cur = activity[id];
  if (cur) setActivity(id, { ...cur, ...patch });
}

/** Re-renders on every progress tick of every download in flight. */
export function useDownloadActivity(): Record<string, DownloadActivity> {
  return useSyncExternalStore(
    (cb) => {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
    () => activity,
  );
}

/** Library-changed notifications (a download finished or was removed) for views that list them. */
export function onLibraryChange(cb: () => void): () => void {
  libraryListeners.add(cb);
  return () => libraryListeners.delete(cb);
}
const libraryListeners = new Set<() => void>();
let libraryVersion = 0;
const libraryChanged = () => {
  libraryVersion++;
  for (const l of libraryListeners) l();
};

/** Re-renders whenever a download lands, is cancelled or removed. */
export function useLibraryVersion(): number {
  return useSyncExternalStore(
    (cb) => {
      libraryListeners.add(cb);
      return () => libraryListeners.delete(cb);
    },
    () => libraryVersion,
  );
}

let downloadedCache: { version: number; ids: Set<string> } | null = null;
/** Item ids with a saved copy here — the item itself and, for episodes, its show. */
export function useDownloadedIds(): Set<string> {
  const version = useLibraryVersion();
  if (downloadedCache?.version !== version) {
    const ids = new Set<string>();
    for (const e of offlineEntries()) {
      ids.add(e.mediaItemId);
      if (e.seriesId) ids.add(e.seriesId);
    }
    downloadedCache = { version, ids };
  }
  return downloadedCache.ids;
}

export type DownloadState =
  | { status: "none" }
  | { status: "preparing" | "saving"; downloadId: string; pct: number }
  | { status: "error"; downloadId: string; error: string }
  | { status: "saved"; entry: OfflineEntry };

/** Where one file stands on this device — drives every download button. */
export function useDownloadState(mediaFileId: string | null): DownloadState {
  const all = useDownloadActivity();
  useLibraryVersion();
  if (!mediaFileId) return { status: "none" };
  const entry = offlineEntries().find((e) => e.mediaFileId === mediaFileId);
  if (entry) return { status: "saved", entry };
  const a = Object.values(all).find((x) => x.mediaFileId === mediaFileId);
  if (!a) return { status: "none" };
  if (a.phase === "error") return { status: "error", downloadId: a.downloadId, error: a.error ?? "download stopped" };
  const pct = a.total > 0 ? Math.min(100, Math.round((a.received / a.total) * 100)) : 0;
  return { status: a.phase === "saving" ? "saving" : "preparing", downloadId: a.downloadId, pct };
}

// ── pending jobs (survive reloads) ──────────────────────────────────────────

type EntryMeta = Omit<OfflineEntry, "sizeBytes" | "mediaFile" | "subtitles" | "fonts" | "savedAt">;

const PENDING_KEY = "hokago_pending_downloads";

function readPending(): Record<string, EntryMeta> {
  try {
    return JSON.parse(localStorage.getItem(PENDING_KEY) ?? "{}") as Record<string, EntryMeta>;
  } catch {
    return {};
  }
}

function writePending(map: Record<string, EntryMeta>): void {
  localStorage.setItem(PENDING_KEY, JSON.stringify(map));
}

function setPending(id: string, meta: EntryMeta | null): void {
  const map = readPending();
  if (meta) map[id] = meta;
  else delete map[id];
  writePending(map);
}

export function pendingDownloads(): EntryMeta[] {
  return Object.values(readPending());
}

/** Display metadata of a job still in flight (null once saved or gone). */
export function pendingMeta(downloadId: string): EntryMeta | null {
  return readPending()[downloadId] ?? null;
}

// ── quality preference ──────────────────────────────────────────────────────

const QUALITY_KEY = "hokago_download_quality";

export function downloadQualityPref(): DownloadQuality | null {
  return (localStorage.getItem(QUALITY_KEY) as DownloadQuality | null) ?? null;
}

export function setDownloadQualityPref(q: DownloadQuality): void {
  localStorage.setItem(QUALITY_KEY, q);
}

// ── options for a file ──────────────────────────────────────────────────────

export interface DownloadOptions {
  qualities: DownloadQuality[];
  /** Text subtitle tracks packaged as sidecars (bitmap ones can't be carried on a browser download). */
  subtitleTrackIds: string[];
}

/** Which qualities this browser can play for a file, best default first. */
export async function fetchDownloadOptions(mediaItemId: string, mediaFileId: string): Promise<DownloadOptions | null> {
  const { data } = await api.GET("/media-items/{id}/files", { params: { path: { id: mediaItemId } } });
  const file = data?.find((f) => f.mediaFileId === mediaFileId);
  if (!file) return null;
  return {
    qualities: qualityOptions(file, BROWSER_DEVICE_PROFILE.supportedVideoCodecs),
    subtitleTrackIds: file.subtitleTracks.filter((t) => !t.requiresBurnIn).map((t) => t.id),
  };
}

// ── start / run ─────────────────────────────────────────────────────────────

let persistAsked = false;

export async function startDownload(opts: {
  mediaItemId: string;
  mediaFileId: string;
  quality: DownloadQuality;
  subtitleTrackIds: string[];
  meta: Omit<EntryMeta, "downloadId" | "mediaItemId" | "mediaFileId" | "quality">;
}): Promise<{ downloadId: string } | { error: string }> {
  // Never blocks — the prompt is advice, shown once alongside the first download.
  maybeShowInstallPrompt();
  if (!persistAsked) {
    persistAsked = true;
    void requestPersistence();
  }
  const create = async () => {
    const deviceId = await ensureDeviceRegistered();
    if (!deviceId) return null;
    return api.POST("/downloads", {
      body: {
        mediaItemId: opts.mediaItemId,
        mediaFileId: opts.mediaFileId,
        deviceId,
        variant: variantFor(opts.quality),
        subtitleTrackIds: opts.subtitleTrackIds,
      },
    });
  };
  let res = await create();
  // The stored device was revoked server-side (sessions/devices admin): link a fresh one, once.
  if (res?.error && (res.error as { error?: string }).error === "device not found") {
    storeDeviceId(null);
    res = await create();
  }
  if (!res) return { error: "couldn't register this browser with the server — try again" };
  const { data, error } = res;
  if (error || !data) return { error: (error as { error?: string } | undefined)?.error ?? "could not start the download" };
  const meta: EntryMeta = {
    ...opts.meta,
    downloadId: data.id,
    mediaItemId: opts.mediaItemId,
    mediaFileId: opts.mediaFileId,
    quality: opts.quality,
  };
  setPending(data.id, meta);
  void runJob(meta);
  libraryChanged();
  // The title's page and artwork must open with no server later.
  void keepDetailOffline(opts.mediaItemId, meta.profileId);
  if (meta.seriesId) void keepDetailOffline(meta.seriesId, meta.profileId);
  void cacheArtwork(artworkOf(meta));
  return { downloadId: data.id };
}

/**
 * Download a movie, or one episode of a show (`ep`), at the remembered
 * quality (or `quality`, which becomes the new default).
 */
export async function downloadItem(
  item: MediaItemDetail,
  ep: EpisodeCard | null,
  profileId: string | null,
  quality?: DownloadQuality,
): Promise<{ downloadId: string } | { error: string }> {
  const mediaItemId = ep?.id ?? item.id;
  const mediaFileId = ep ? ep.mediaFileId : item.mediaFileId;
  if (!mediaFileId) return { error: "nothing to download yet" };
  const options = await fetchDownloadOptions(mediaItemId, mediaFileId).catch(() => null);
  if (!options || options.qualities.length === 0) return { error: "this can't be downloaded in this browser" };
  if (quality) setDownloadQualityPref(quality);
  const pref = quality ?? downloadQualityPref();
  const chosen = pref && options.qualities.includes(pref) ? pref : options.qualities[0];
  return startDownload({
    mediaItemId,
    mediaFileId,
    quality: chosen,
    subtitleTrackIds: options.subtitleTrackIds,
    meta: {
      profileId,
      title: item.title,
      kind: ep ? (ep.kind === "MOVIE" ? "MOVIE" : "EPISODE") : "MOVIE",
      subtitle: ep?.title,
      seriesId: ep ? item.id : undefined,
      seasonNumber: ep?.seasonNumber ?? null,
      episodeNumber: ep?.episodeNumber ?? null,
      posterUrl: item.posterUrl ?? undefined,
      // An episode's own still, else the title's backdrop.
      backdropUrl: (ep ? ep.posterUrl : item.backdropUrl) ?? undefined,
      durationMs: ep?.runtimeMs ?? null,
    },
  });
}

/** Everything in `items` not already saved or on its way — one after another, so the server queue stays fair. */
export async function downloadMany(item: MediaItemDetail, eps: EpisodeCard[], profileId: string | null): Promise<string | null> {
  const busy = new Set([...offlineEntries().map((e) => e.mediaFileId), ...pendingDownloads().map((m) => m.mediaFileId)]);
  for (const ep of eps) {
    if (!ep.mediaFileId || busy.has(ep.mediaFileId)) continue;
    const res = await downloadItem(item, ep, profileId);
    if ("error" in res) return res.error;
  }
  return null;
}

const POLL_MS = 2000;
// Server-side transcodes of a long film can take a while; the job stays
// pending past this and resumes polling on the next boot or Retry.
const POLL_TIMEOUT_MS = 60 * 60 * 1000;
const running = new Set<string>();

async function waitReady(id: string): Promise<"READY" | "FAILED" | "GONE" | "TIMEOUT"> {
  const started = Date.now();
  for (;;) {
    if (!running.has(id)) return "TIMEOUT"; // cancelled meanwhile
    const { data, response } = await api.GET("/downloads/{id}", { params: { path: { id } } });
    if (response?.status === 404) return "GONE";
    if (data?.status === "READY" || data?.status === "FAILED") return data.status;
    if (Date.now() - started > POLL_TIMEOUT_MS) return "TIMEOUT";
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

function extOf(filename: string, fallback: string): string {
  const m = /\.([a-z0-9]{1,5})$/i.exec(filename);
  return (m?.[1] ?? fallback).toLowerCase();
}

/** Flat OPFS names for every artifact file — the server's names can carry spaces/brackets and subdirs. */
function fileSpecs(downloadId: string, m: DownloadArtifactManifest): { specs: FileSpec[]; mediaFile: string; subtitles: OfflineSubtitle[]; fonts: string[] } {
  if (!m.media) throw new Error("the server's download has no media file");
  const mediaFile = `media.${extOf(m.media.filename, "mp4")}`;
  const specs: FileSpec[] = [{ name: mediaFile, url: m.media.url, ranged: true, expectedSize: m.media.sizeBytes }];
  const subtitles: OfflineSubtitle[] = m.subtitles.map((s) => {
    const file = `sub-${s.trackId}.${extOf(s.filename, "srt")}`;
    specs.push({ name: file, url: `/downloads/${downloadId}/artifact/subtitles/${s.trackId}`, ranged: false, expectedSize: null });
    return { trackId: s.trackId, file, format: s.format, lang: s.lang };
  });
  const fonts = m.fonts.map((f) => {
    const file = `font-${f.hash}.${extOf(f.filename, "ttf")}`;
    specs.push({ name: file, url: f.url, ranged: false, expectedSize: null });
    return file;
  });
  return { specs, mediaFile, subtitles, fonts };
}

async function runJob(meta: EntryMeta): Promise<void> {
  const id = meta.downloadId;
  if (running.has(id)) return;
  running.add(id);
  const base: DownloadActivity = { downloadId: id, mediaItemId: meta.mediaItemId, mediaFileId: meta.mediaFileId, phase: "building", received: 0, total: 0 };
  const fail = (message: string) => {
    running.delete(id);
    setActivity(id, { ...base, phase: "error", error: message });
  };
  setActivity(id, base);

  let status: Awaited<ReturnType<typeof waitReady>>;
  try {
    status = await waitReady(id);
  } catch {
    return fail("server unreachable — it'll pick up again when you're back online");
  }
  if (!running.has(id)) return;
  if (status === "GONE") {
    running.delete(id);
    setPending(id, null);
    setActivity(id, null);
    await removeFiles(id);
    return;
  }
  if (status === "FAILED") return fail("the server couldn't prepare this download");
  if (status === "TIMEOUT") return fail("the server is still preparing this — try again later");

  const { data: manifest } = await api.GET("/downloads/{id}/artifact", { params: { path: { id } } }).catch(() => ({ data: undefined }));
  if (!running.has(id)) return;
  if (!manifest) return fail("couldn't read the download from the server");
  let plan: ReturnType<typeof fileSpecs>;
  try {
    plan = fileSpecs(id, manifest);
  } catch (err) {
    return fail(err instanceof Error ? err.message : "bad download");
  }

  // Storage guard: what's still missing vs what the browser says is free.
  const expected = manifest.media?.sizeBytes ?? null;
  if (expected !== null) {
    const onDisk = (await listLocal().catch(() => [])).find((l) => l.downloadId === id)?.bytes ?? 0;
    const shortfall = quotaShortfall(Math.max(0, expected - onDisk), await storageEstimate());
    if (!running.has(id)) return;
    if (shortfall) return fail(quotaMessage(shortfall));
  }

  // Cancelled while we awaited the manifest/quota check: don't recreate files.
  if (!running.has(id)) return;
  setActivity(id, { ...base, phase: "saving", total: expected ?? 0 });
  saveFiles(id, plan.specs, (e) => {
    // Cancelled mid-save: a late progress/done event must not resurrect the entry.
    if (!running.has(id)) return;
    if (e.type === "progress") {
      patchActivity(id, { received: e.received, total: e.total });
      return;
    }
    running.delete(id);
    if (e.type === "error") {
      if (e.kind === "quota" || e.kind === "gone") setPending(id, null);
      setActivity(id, { ...base, phase: "error", error: e.message });
      return;
    }
    const sizeBytes = e.files.reduce((n, f) => n + f.size, 0);
    recordOfflineEntry({
      ...meta,
      sizeBytes,
      mediaFile: plan.mediaFile,
      subtitles: plan.subtitles,
      fonts: plan.fonts,
      savedAt: new Date().toISOString(),
    });
    setPending(id, null);
    setActivity(id, null);
    libraryChanged();
  });
}

/** Re-run a pending job that stopped (network drop, timeout) — resumes from the bytes on disk. */
export function retryDownload(downloadId: string): void {
  const meta = readPending()[downloadId];
  if (meta) void runJob(meta);
}

export function isPending(downloadId: string): boolean {
  return downloadId in readPending();
}

export function qualityOfRow(row: Pick<DownloadInfo, "variant" | "targetHeight">): DownloadQuality {
  if (row.variant === "original") return "original";
  return (row.targetHeight ?? 1080) <= 720 ? "720p" : "1080p";
}

/**
 * A server row for this device with no local job (its pending record was
 * lost, e.g. storage cleared mid-download): fetch display metadata and save it.
 */
export async function adoptServerDownload(row: DownloadInfo, profileId: string | null): Promise<void> {
  const detail = await fetchMediaItemDetail(row.mediaItemId, profileId);
  const meta: EntryMeta = {
    downloadId: row.id,
    mediaItemId: row.mediaItemId,
    mediaFileId: row.mediaFileId,
    profileId,
    title: detail?.title ?? "Download",
    kind: detail?.kind === "EPISODE" ? "EPISODE" : "MOVIE",
    posterUrl: detail?.posterUrl ?? undefined,
    backdropUrl: detail?.backdropUrl ?? undefined,
    durationMs: null,
    quality: qualityOfRow(row),
  };
  setPending(row.id, meta);
  void runJob(meta);
}

/** Boot: pick up every job a reload/closed tab interrupted. Quiet when offline — it errors per job and retries next boot. */
export function resumePendingDownloads(): void {
  if (!canDownload() || !localStorage.getItem("hokago_access_token")) return;
  for (const meta of pendingDownloads()) void runJob(meta);
}

// ── cancel / remove ─────────────────────────────────────────────────────────

async function deleteServerRow(id: string): Promise<void> {
  await api.DELETE("/downloads/{id}", { params: { path: { id } } }).catch(() => {});
}

/** Stop an in-flight download: partial files deleted, server row dropped. */
export async function cancelDownload(downloadId: string): Promise<void> {
  running.delete(downloadId);
  setPending(downloadId, null);
  setActivity(downloadId, null);
  await removeFiles(downloadId);
  await deleteServerRow(downloadId);
  libraryChanged();
  pruneOfflineExtras();
}

/** Remove a download everywhere: OPFS files, the offline entry, and the server row (best-effort offline). */
export async function removeDownload(downloadId: string): Promise<void> {
  running.delete(downloadId);
  setPending(downloadId, null);
  setActivity(downloadId, null);
  removeOfflineEntry(downloadId);
  await removeFiles(downloadId);
  await deleteServerRow(downloadId);
  libraryChanged();
  pruneOfflineExtras();
}

/** Detail snapshots + cached artwork nothing on this device needs anymore. */
function pruneOfflineExtras(): void {
  const kept = [...offlineEntries(), ...pendingDownloads()];
  pruneDetailSnapshots(new Set(kept.flatMap((e) => [e.mediaItemId, ...(e.seriesId ? [e.seriesId] : [])])));
  void pruneArtwork(new Set(kept.flatMap(artworkOf)));
}

/** Everything in this browser, plus the given server rows (this device's). */
export async function removeAllDownloads(serverIds: string[]): Promise<void> {
  const ids = new Set([...serverIds, ...Object.keys(readPending()), ...offlineEntries().map((e) => e.downloadId)]);
  for (const id of ids) {
    running.delete(id);
    setActivity(id, null);
  }
  writePending({});
  clearOfflineEntries();
  await removeAllFiles();
  await Promise.all([...ids].map(deleteServerRow));
  libraryChanged();
  pruneOfflineExtras();
}

/**
 * Sign-out: sync what was watched offline, then take every download off this
 * device (like the streaming apps) — whoever signs in here next must not
 * inherit them. Bounded so a dead server never holds up signing out.
 */
export async function forgetDownloads(): Promise<void> {
  const work = (async () => {
    await flushWatchSync(null).catch(() => 0);
    await removeAllDownloads([]).catch(() => {});
  })();
  await Promise.race([work, new Promise((r) => setTimeout(r, 5000))]);
}

/**
 * Make OPFS, the offline manifest, pending jobs and the server agree:
 *   - OPFS directories nobody references (a crash between cancel steps,
 *     a manifest wiped by hand) are deleted,
 *   - pending jobs whose server row is gone are dropped with their partials.
 * Saved entries whose server row is gone stay — the bytes still play — and
 * the Downloads view shows them as kept on this device only.
 * `serverIds` is null when the server couldn't be asked (offline).
 */
export async function reconcileDownloads(serverIds: Set<string> | null): Promise<void> {
  const pending = readPending();
  const saved = new Set(offlineEntries().map((e) => e.downloadId));
  if (serverIds) {
    for (const id of Object.keys(pending)) {
      if (!serverIds.has(id) && !running.has(id)) {
        setPending(id, null);
        setActivity(id, null);
        delete pending[id];
      }
    }
  }
  // OPFS unreadable right now → skip cleanup rather than guess.
  const local = await listLocal().catch(() => null);
  if (!local) return;
  for (const { downloadId } of local) {
    if (!saved.has(downloadId) && !(downloadId in pending) && !running.has(downloadId)) await removeFiles(downloadId);
  }
}
