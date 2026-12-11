/**
 * Offline library bookkeeping (localStorage), next to the bytes in OPFS:
 *   - a manifest of what's saved in this browser, with the display metadata
 *     captured at download time (title, poster, episode label…) so the
 *     offline library renders with no server,
 *   - a watch-progress queue that flushes to /watch-state/sync on reconnect.
 *
 * localStorage and OPFS share an origin and an eviction fate, so the
 * manifest and the files go together; reconcileOfflineManifest() still
 * treats OPFS as the truth for which bytes exist.
 */
import { ensureAccessToken } from "./api-client";
import type { DownloadQuality } from "./download-logic";
import { listLocal } from "./opfs";

export interface OfflineSubtitle {
  trackId: string;
  /** OPFS file name inside downloads/<downloadId>/ */
  file: string;
  /** Server format tag: ASS / SSA / SRT / VTT / TX3G (TX3G sidecars are SRT text). */
  format: string;
  lang: string | null;
}

export interface OfflineEntry {
  downloadId: string;
  mediaItemId: string;
  mediaFileId: string;
  /** The profile that downloaded it — offline playback has no /profiles to ask. */
  profileId: string | null;
  title: string;
  kind: "MOVIE" | "SERIES" | "EPISODE";
  /** Episode title/label (e.g. "Episode 3") for a series download. */
  subtitle?: string;
  posterUrl?: string;
  backdropUrl?: string;
  durationMs: number | null;
  sizeBytes: number;
  quality: DownloadQuality;
  /** OPFS file name of the playable media. */
  mediaFile: string;
  subtitles: OfflineSubtitle[];
  /** OPFS file names of the fonts the ASS tracks need (JASSUB offline). */
  fonts: string[];
  savedAt: string;
}

const MANIFEST_KEY = "hokago_offline_library";
const QUEUE_KEY = "hokago_offline_watch_queue";

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function readManifest(): Record<string, OfflineEntry> {
  const map = readJson<Record<string, OfflineEntry>>(MANIFEST_KEY, {});
  // Entries written by the retired native shells (localPath, no mediaFile) can't be played here.
  for (const id of Object.keys(map)) if (typeof map[id]?.mediaFile !== "string") delete map[id];
  return map;
}

function writeManifest(map: Record<string, OfflineEntry>): void {
  localStorage.setItem(MANIFEST_KEY, JSON.stringify(map));
}

/** Register a fully-saved download with its display metadata. */
export function recordOfflineEntry(entry: OfflineEntry): void {
  const map = readManifest();
  map[entry.downloadId] = entry;
  writeManifest(map);
}

export function offlineEntries(): OfflineEntry[] {
  return Object.values(readManifest()).sort((a, b) => a.title.localeCompare(b.title));
}

export function offlineEntry(downloadId: string): OfflineEntry | null {
  return readManifest()[downloadId] ?? null;
}

export function removeOfflineEntry(downloadId: string): void {
  const map = readManifest();
  delete map[downloadId];
  writeManifest(map);
}

export function clearOfflineEntries(): void {
  writeManifest({});
}

/** Drop manifest entries whose files are gone from OPFS (evicted, cleared site data). */
export async function reconcileOfflineManifest(): Promise<OfflineEntry[]> {
  try {
    const onDisk = new Set((await listLocal()).map((l) => l.downloadId));
    const map = readManifest();
    let changed = false;
    for (const id of Object.keys(map)) {
      if (!onDisk.has(id)) {
        delete map[id];
        changed = true;
      }
    }
    if (changed) writeManifest(map);
  } catch {
    // OPFS unreadable — keep what we have
  }
  return offlineEntries();
}

// ── Offline watch-state queue ───────────────────────────────────────────────

export interface OfflineWatchEntry {
  mediaItemId: string;
  positionMs: number;
  durationMs: number | null;
  watched: boolean;
  lastWatchedAt: string | null;
}

type QueuedWatch = OfflineWatchEntry & { profileId: string | null };

function readQueue(): Record<string, QueuedWatch> {
  return readJson<Record<string, QueuedWatch>>(QUEUE_KEY, {});
}

function writeQueue(q: Record<string, QueuedWatch>): void {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
}

/** The not-yet-synced position for an item, if offline playback left one. */
export function queuedWatch(mediaItemId: string): OfflineWatchEntry | null {
  return readQueue()[mediaItemId] ?? null;
}

/** Queue a position change for later sync (offline playback only). */
export function queueWatchState(entry: OfflineWatchEntry, profileId: string | null): void {
  const q = readQueue();
  const prev = q[entry.mediaItemId];
  if (prev && (prev.lastWatchedAt ?? "") > (entry.lastWatchedAt ?? "")) return; // never regress
  q[entry.mediaItemId] = { ...entry, profileId };
  writeQueue(q);
}

/**
 * Flush the queue to /watch-state/sync, one call per profile. Called when
 * connectivity returns; entries are only dropped on a successful response.
 * Entries queued without a profile use the live session's.
 */
export async function flushWatchSync(fallbackProfileId: string | null): Promise<number> {
  const queued = Object.values(readQueue());
  if (queued.length === 0) return 0;
  const byProfile = new Map<string, QueuedWatch[]>();
  for (const e of queued) {
    const pid = e.profileId ?? fallbackProfileId;
    if (!pid) continue;
    byProfile.set(pid, [...(byProfile.get(pid) ?? []), e]);
  }
  const token = await ensureAccessToken();
  let synced = 0;
  for (const [profileId, list] of byProfile) {
    const entries = list.map(({ profileId: _p, ...e }) => e);
    const res = await fetch("/watch-state/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ profileId, entries }),
    });
    // One profile's failure must not block the others. 400/404 (e.g. a profile
    // queued by another account that signed out) will never succeed: drop
    // those entries. Anything else (401, 5xx) stays queued for next reconnect.
    const permanent = res.status === 400 || res.status === 404;
    if (!res.ok && !permanent) continue;
    const q = readQueue();
    for (const e of list) if (q[e.mediaItemId]?.lastWatchedAt === e.lastWatchedAt) delete q[e.mediaItemId];
    writeQueue(q);
    if (res.ok) synced += list.length;
  }
  return synced;
}
