import { useCallback, useEffect, useMemo, useState } from "react";
import type { DownloadInfo } from "@hokago/contract/downloads";
import { api } from "../api-client";
import { getDeviceId, ensureDeviceRegistered } from "../device";
import { fetchMediaItemDetail } from "../browse-api";
import { useProfileId } from "../profile";
import {
  adoptServerDownload,
  canDownload,
  cancelDownload,
  isPending,
  onLibraryChange,
  pauseAll,
  pauseDownload,
  resumeAll,
  resumeDownload,
  pendingMeta,
  qualityOfRow,
  reconcileDownloads,
  removeAllDownloads,
  removeDownload,
  retryDownload,
  startDownload,
  useDownloadActivity,
  type DownloadActivity,
} from "../downloads";
import { fmtBytes, fmtEta, fmtRate } from "../download-logic";
import { installAdviceApplies, openInstallPrompt } from "../install-prompt";
import { offlineEntries, queuedWatch, reconcileOfflineManifest, type OfflineEntry } from "../offline";
import { storageEstimate } from "../opfs";
import { paths, useRouter } from "../router";
import { Icon } from "../ui/icons";
import { useWiiSound } from "../ui/useWiiSound";
import { useOnline } from "../useConnectivity";

/**
 * Downloads, the way a streaming app does them: movies and shows at the top
 * level, a show opens into its downloaded episodes by season. Everything
 * here plays in the regular player, online or not.
 */

const STATUS_LABEL: Record<DownloadInfo["status"], string> = {
  QUEUED: "Waiting for the server…",
  PROCESSING: "Preparing on the server…",
  READY: "Ready to save",
  FAILED: "Failed",
};

/** One download: the server's row for this device, the saved copy, or both. */
interface Row {
  id: string;
  server: DownloadInfo | null;
  local: OfflineEntry | null;
  /** Display metadata: the saved entry, else the in-flight job's. */
  info: {
    mediaItemId: string;
    mediaFileId: string;
    title: string;
    subtitle?: string;
    seriesId?: string;
    seasonNumber?: number | null;
    episodeNumber?: number | null;
    posterUrl?: string;
    backdropUrl?: string;
    quality: string | null;
    profileId: string | null;
  };
}

/** Watched progress (0..1) and done flag per item id, from the title's detail (snapshot offline) + unsynced local plays. */
type Progress = Record<string, { pct: number; watched: boolean }>;

function useProgress(detailIds: string[], profileId: string | null, tick: number): Progress {
  const [progress, setProgress] = useState<Progress>({});
  const key = detailIds.join(",");
  useEffect(() => {
    let cancelled = false;
    void Promise.all(detailIds.map((id) => fetchMediaItemDetail(id, profileId).catch(() => null))).then((details) => {
      if (cancelled) return;
      const out: Progress = {};
      const put = (id: string, positionMs: number, durationMs: number | null, watched: boolean) => {
        const q = queuedWatch(id);
        const pos = q?.positionMs ?? positionMs;
        const dur = q?.durationMs ?? durationMs;
        out[id] = { pct: dur ? Math.min(1, pos / dur) : 0, watched: watched || !!q?.watched };
      };
      for (const d of details) {
        if (!d) continue;
        if (d.watch) put(d.id, d.watch.positionMs, d.watch.durationMs, d.watch.watched);
        for (const ep of [...d.episodes, ...d.movies]) put(ep.id, ep.positionMs, ep.runtimeMs, ep.watched);
      }
      setProgress(out);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, profileId, tick]);
  return progress;
}

function StorageLine({ refresh }: { refresh: number }) {
  const [est, setEst] = useState<{ usage?: number; quota?: number } | null>(null);
  useEffect(() => {
    void storageEstimate().then(setEst);
  }, [refresh]);
  if (!est || est.usage === undefined) return null;
  const free = est.quota !== undefined ? Math.max(0, est.quota - est.usage) : null;
  const pct = est.quota ? Math.min(100, Math.max(1, (est.usage / est.quota) * 100)) : null;
  return (
    <span className="flex max-w-[360px] flex-col gap-1.5">
      {pct !== null && (
        <span className="block h-1.5 overflow-hidden rounded-full bg-line">
          <span className="block h-full rounded-full bg-wii-deep" style={{ width: `${pct}%` }} />
        </span>
      )}
      <span className="text-small tabular-nums text-ink-3">
        {fmtBytes(est.usage)} used{free !== null && <> · {fmtBytes(free)} free on this device</>}
      </span>
    </span>
  );
}

function Art({ url, wide, className = "" }: { url?: string; wide?: boolean; className?: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className={`relative block shrink-0 overflow-hidden rounded-xl bg-paper ring-1 ring-line ${wide ? "aspect-video w-32 max-sm:w-28" : "h-[84px] w-14"} ${className}`}>
      <span className="absolute inset-0 flex items-center justify-center">
        <Icon name="film" className="h-5 w-5 text-ink-3" />
      </span>
      {url && !failed && <img src={url} alt="" loading="lazy" className="relative h-full w-full object-cover" onError={() => setFailed(true)} />}
    </span>
  );
}

/** Play glyph over a download's art — the whole row plays, like a streaming app. */
function PlayOverlay({ small }: { small?: boolean }) {
  return (
    <span className="absolute inset-0 flex items-center justify-center">
      <span className={`flex items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm ${small ? "h-8 w-8" : "h-10 w-10"}`}>
        <Icon name="play" className="ml-0.5 h-4 w-4" />
      </span>
    </span>
  );
}

/** Trash that asks once: first tap arms "Remove", second removes; disarms itself after 3s. */
function RemoveButton({ inFlight, onRemove }: { inFlight: boolean; onRemove: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(t);
  }, [armed]);
  if (armed && !inFlight) {
    return (
      <button className="h-9 shrink-0 rounded-full bg-accent px-3.5 text-small font-bold text-white transition-transform active:scale-95" onClick={onRemove}>
        Remove
      </button>
    );
  }
  return (
    <button
      className="icobtn flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-accent/10 hover:text-accent"
      title={inFlight ? "Cancel download" : "Remove download"}
      aria-label={inFlight ? "Cancel download" : "Remove download"}
      onClick={inFlight ? onRemove : () => setArmed(true)}
    >
      <Icon name={inFlight ? "x" : "trash"} className="h-4 w-4" />
    </button>
  );
}

function WatchedBar({ p }: { p?: { pct: number; watched: boolean } }) {
  if (!p || (!p.watched && p.pct <= 0.01)) return null;
  return (
    <span className="absolute inset-x-1.5 bottom-1.5 h-1 overflow-hidden rounded-full bg-black/40">
      <span className="block h-full rounded-full bg-wii" style={{ width: `${p.watched ? 100 : Math.round(p.pct * 100)}%` }} />
    </span>
  );
}

function caption(r: Row, a: DownloadActivity | undefined): { text: string; tone: "muted" | "bad" } {
  const q = r.info.quality ? `${r.info.quality} · ` : "";
  if (a?.phase === "building") {
    if (a.upNext) return { text: `${q}Ready · downloads after the ones in progress`, tone: "muted" };
    if (a.queued) return { text: `${q}Waiting for the server…`, tone: "muted" };
    return { text: `${q}Preparing on the server${a.prepPct != null ? ` · ${a.prepPct}%` : "…"}`, tone: "muted" };
  }
  if (a?.phase === "saving" || a?.phase === "paused") {
    const pct = a.total > 0 ? Math.min(100, Math.round((a.received / a.total) * 100)) : 0;
    const parts = [a.phase === "paused" ? `Paused at ${pct}%` : `Downloading ${pct}%`];
    if (a.total > 0) parts.push(`${fmtBytes(a.received)} of ${fmtBytes(a.total)}`);
    if (a.phase === "saving" && a.bytesPerSec) {
      parts.push(fmtRate(a.bytesPerSec));
      const eta = fmtEta(a.total - a.received, a.bytesPerSec);
      if (eta) parts.push(eta);
    }
    return { text: parts.join(" · "), tone: "muted" };
  }
  if (a?.phase === "error") return { text: a.error ?? "Stopped", tone: "bad" };
  if (r.local) return { text: `${q}${fmtBytes(r.local.sizeBytes)}`, tone: "muted" };
  const d = r.server;
  if (!d) return { text: "", tone: "muted" };
  if (d.status === "FAILED") return { text: d.error ?? "The server couldn't prepare this", tone: "bad" };
  if (d.status === "READY") return { text: `${q}${fmtBytes(d.sizeBytes)} · ${STATUS_LABEL.READY}`, tone: "muted" };
  return { text: `${q}${STATUS_LABEL[d.status]}`, tone: "muted" };
}

/** Everything in flight at once: count, combined speed, bytes left, pause/resume all. */
function Overall({ activity, online }: { activity: Record<string, DownloadActivity>; online: boolean }) {
  const all = Object.values(activity);
  const active = all.filter((a) => a.phase === "building" || a.phase === "saving");
  const paused = all.filter((a) => a.phase === "paused");
  if (active.length === 0 && paused.length === 0) return null;
  const saving = active.filter((a) => a.phase === "saving");
  const received = [...saving, ...paused].reduce((n, a) => n + a.received, 0);
  const total = [...saving, ...paused].reduce((n, a) => n + a.total, 0);
  const speed = saving.reduce((n, a) => n + (a.bytesPerSec ?? 0), 0);
  const parts: string[] = [];
  if (active.length > 0) parts.push(`${active.length} downloading`);
  if (paused.length > 0) parts.push(`${paused.length} paused`);
  if (total > 0) parts.push(`${fmtBytes(received)} of ${fmtBytes(total)}`);
  if (speed > 0) {
    parts.push(fmtRate(speed));
    const left = saving.reduce((n, a) => n + Math.max(0, a.total - a.received), 0);
    const eta = fmtEta(left, speed);
    if (eta) parts.push(eta);
  }
  return (
    <div className="mt-3 flex max-w-[560px] items-center gap-3">
      <span className="min-w-0 flex-1">
        {total > 0 && (
          <span className="mb-1.5 block h-1.5 overflow-hidden rounded-full bg-line">
            <span className="block h-full rounded-full bg-wii-deep transition-[width] duration-500 ease-smooth" style={{ width: `${Math.min(100, (received / total) * 100)}%` }} />
          </span>
        )}
        <span className="block truncate text-small tabular-nums text-ink-3">{parts.join(" · ")}</span>
      </span>
      {active.length > 0 ? (
        <button className="btn btn-ghost shrink-0" onClick={() => void pauseAll()}>
          <Icon name="pause" className="h-4 w-4" />
          Pause all
        </button>
      ) : (
        <button className="btn btn-ghost shrink-0" disabled={!online} onClick={() => resumeAll()}>
          <Icon name="play" className="h-4 w-4" />
          Resume all
        </button>
      )}
    </div>
  );
}

const epLabel = (r: Row) =>
  r.info.episodeNumber != null ? `E${r.info.episodeNumber}${r.info.subtitle ? ` · ${r.info.subtitle}` : ""}` : (r.info.subtitle ?? r.info.title);

export function DownloadsView({ seriesId = null }: { seriesId?: string | null }) {
  const { navigate } = useRouter();
  const s = useWiiSound();
  const profileId = useProfileId();
  const online = useOnline();
  const activity = useDownloadActivity();
  const [server, setServer] = useState<DownloadInfo[] | null>(null);
  const [local, setLocal] = useState<OfflineEntry[]>(() => offlineEntries());
  const [titles, setTitles] = useState<Record<string, { title: string; poster?: string }>>({});
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const load = useCallback(async () => {
    setLocal(await reconcileOfflineManifest());
    setTick((t) => t + 1);
    const deviceId = getDeviceId() ?? (await ensureDeviceRegistered().catch(() => null));
    try {
      if (!deviceId) throw new Error();
      const { data, error } = await api.GET("/downloads", { params: { query: { deviceId } } });
      if (error || !data) throw new Error();
      const rows = data.map((d) => ({ ...d, createdAt: new Date(d.createdAt ?? Date.now()), updatedAt: new Date(d.updatedAt ?? Date.now()) }));
      setServer(rows);
      await reconcileDownloads(new Set(rows.map((r) => r.id)));
    } catch {
      // Offline (or signed out): just what's in this browser.
      setServer([]);
      await reconcileDownloads(null);
    }
    setLocal(offlineEntries());
  }, []);

  useEffect(() => {
    void load();
    const off = onLibraryChange(() => void load());
    const id = setInterval(() => {
      // Keep polling while the server is still building something.
      setServer((prev) => {
        if (prev?.some((d) => d.status === "QUEUED" || d.status === "PROCESSING")) void load();
        return prev;
      });
    }, 3000);
    return () => {
      off();
      clearInterval(id);
    };
  }, [load]);

  // Rows the browser has no metadata for (a lost pending job): ask the server.
  useEffect(() => {
    if (!server) return;
    const known = new Set([...local.map((e) => e.downloadId)]);
    const missing = server.filter((d) => !known.has(d.id) && !pendingMeta(d.id) && !(d.mediaItemId in titles)).map((d) => d.mediaItemId);
    for (const id of new Set(missing)) {
      void fetchMediaItemDetail(id, profileId ?? undefined)
        .then((item) => setTitles((t) => ({ ...t, [id]: { title: item?.title ?? "Untitled", poster: item?.posterUrl ?? undefined } })))
        .catch(() => {});
    }
  }, [server, local, titles, profileId]);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    const byId = new Map(local.map((e) => [e.downloadId, e]));
    const make = (id: string, d: DownloadInfo | null, e: OfflineEntry | null): Row => {
      const m = e ?? pendingMeta(id);
      const fallback = d ? titles[d.mediaItemId] : undefined;
      return {
        id,
        server: d,
        local: e,
        info: {
          mediaItemId: m?.mediaItemId ?? d!.mediaItemId,
          mediaFileId: m?.mediaFileId ?? d!.mediaFileId,
          title: m?.title ?? fallback?.title ?? "…",
          subtitle: m?.subtitle,
          seriesId: m?.seriesId,
          seasonNumber: m?.seasonNumber,
          episodeNumber: m?.episodeNumber,
          posterUrl: m?.posterUrl ?? fallback?.poster,
          backdropUrl: m?.backdropUrl,
          quality: m?.quality ?? (d ? qualityOfRow(d) : null),
          profileId: m?.profileId ?? null,
        },
      };
    };
    for (const d of server ?? []) {
      out.push(make(d.id, d, byId.get(d.id) ?? null));
      byId.delete(d.id);
    }
    for (const e of byId.values()) out.push(make(e.downloadId, null, e));
    return out;
  }, [server, local, titles]);

  const play = (r: Row) => {
    s.select();
    navigate(paths.player(r.info.mediaFileId, r.info.mediaItemId, r.info.profileId ?? profileId ?? "dev"));
  };

  const retryFailed = async (r: Row) => {
    const d = r.server!;
    s.select();
    setError(null);
    const meta = pendingMeta(d.id);
    await removeDownload(d.id);
    const res = await startDownload({
      mediaItemId: d.mediaItemId,
      mediaFileId: d.mediaFileId,
      quality: qualityOfRow(d),
      subtitleTrackIds: d.subtitleTrackIds,
      audioStreamIndex: d.audioStreamIndex,
      meta: meta ?? { profileId, title: r.info.title, kind: "MOVIE", posterUrl: r.info.posterUrl, durationMs: null },
    });
    if ("error" in res) setError(res.error);
    void load();
  };

  const removeAll = async () => {
    if (!confirm("Remove every download from this device? You can download them again any time.")) return;
    s.select();
    await removeAllDownloads((server ?? []).map((d) => d.id));
    void load();
  };

  /** The right-hand controls of one download. */
  const actions = (r: Row) => {
    const a = activity[r.id];
    const d = r.server;
    const inFlight = a !== undefined && a.phase !== "error";
    return (
      <div className="flex shrink-0 items-center gap-1.5">
        {a?.phase === "paused" ? (
          <button className="btn btn-ghost max-sm:!px-3.5" disabled={!online} onClick={() => (s.select(), resumeDownload(r.id))}>
            <Icon name="play" className="h-4 w-4" />
            <span className="max-sm:sr-only">Resume</span>
          </button>
        ) : inFlight ? (
          <button className="btn btn-ghost max-sm:!px-3.5" aria-label="Pause download" onClick={() => (s.select(), void pauseDownload(r.id))}>
            <Icon name="pause" className="h-4 w-4" />
          </button>
        ) : a?.phase === "error" && isPending(r.id) ? (
          <button className="btn btn-ghost max-sm:!px-3.5" onClick={() => retryDownload(r.id)}>
            <Icon name="refresh" className="h-4 w-4" />
            <span className="max-sm:sr-only">Resume</span>
          </button>
        ) : r.local ? null : d?.status === "READY" && online ? (
          <button
            className="btn btn-primary max-sm:!px-3.5"
            onClick={() => {
              s.select();
              void adoptServerDownload(d, profileId);
            }}
          >
            <Icon name="download" className="h-4 w-4" />
            <span className="max-sm:sr-only">Save</span>
          </button>
        ) : d?.status === "FAILED" && online ? (
          <button className="btn btn-ghost max-sm:!px-3.5" onClick={() => void retryFailed(r)}>
            <Icon name="refresh" className="h-4 w-4" />
            <span className="max-sm:sr-only">Retry</span>
          </button>
        ) : null}
        <RemoveButton
          inFlight={inFlight}
          onRemove={() => {
            s.select();
            void (inFlight ? cancelDownload(r.id) : removeDownload(r.id)).then(load);
          }}
        />
      </div>
    );
  };

  /** Caption + live progress bar under a title. */
  const status = (r: Row) => {
    const a = activity[r.id];
    const cap = caption(r, a);
    const pct =
      (a?.phase === "saving" || a?.phase === "paused") && a.total > 0
        ? Math.min(100, Math.round((a.received / a.total) * 100))
        : a?.phase === "building" && a.prepPct != null
          ? a.prepPct
          : null;
    // Saving fills solid; server prep and paused fill muted.
    const fill = a?.phase === "saving" ? "bg-wii-deep" : "bg-ink-3";
    return (
      <>
        <span className={`mt-0.5 block truncate text-small tabular-nums ${cap.tone === "bad" ? "font-semibold text-accent" : "text-ink-3"}`}>{cap.text}</span>
        {pct !== null && (
          <span className="mt-2 block h-1.5 w-full overflow-hidden rounded-full bg-line">
            <span className={`block h-full rounded-full ${fill} transition-[width] duration-500 ease-smooth`} style={{ width: `${pct}%` }} />
          </span>
        )}
      </>
    );
  };

  // ── one show's episodes ───────────────────────────────────────────────────
  const showRows = seriesId ? rows.filter((r) => r.info.seriesId === seriesId) : [];
  const topGroups = useMemo(() => {
    const groups = new Map<string, Row[]>();
    for (const r of rows) {
      const key = r.info.seriesId ?? r.id;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    return [...groups.entries()];
  }, [rows]);
  const progress = useProgress(
    seriesId ? [seriesId] : topGroups.filter(([, rs]) => !rs[0].info.seriesId).map(([, rs]) => rs[0].info.mediaItemId),
    profileId,
    tick,
  );

  if (!canDownload()) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-8 text-center">
        <h1 className="font-display text-title font-bold">Downloads</h1>
        <p className="max-w-[420px] text-meta text-ink-2">
          This browser can't save downloads. Downloads need a current browser and hokago opened over https (or on localhost).
        </p>
      </div>
    );
  }

  if (seriesId) {
    const showTitle = showRows[0]?.info.title ?? "Downloads";
    const seasons = new Map<number | null, Row[]>();
    for (const r of [...showRows].sort((a, b) => (a.info.seasonNumber ?? 0) - (b.info.seasonNumber ?? 0) || (a.info.episodeNumber ?? 0) - (b.info.episodeNumber ?? 0))) {
      const k = r.info.seasonNumber ?? null;
      seasons.set(k, [...(seasons.get(k) ?? []), r]);
    }
    const total = showRows.reduce((n, r) => n + (r.local?.sizeBytes ?? 0), 0);
    return (
      <div className="mx-auto min-h-screen max-w-[900px] px-6 pb-24 pt-28">
        <button className="mb-4 flex items-center gap-1.5 text-small font-semibold text-ink-3 transition-colors hover:text-wii-deep" onClick={() => navigate(paths.downloads())}>
          <Icon name="back" className="h-4 w-4" />
          Downloads
        </button>
        <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-display text-title font-bold">{showTitle}</h1>
            <p className="text-meta text-ink-3">
              {showRows.length} {showRows.length === 1 ? "episode" : "episodes"}
              {total > 0 && <> · {fmtBytes(total)}</>}
            </p>
          </div>
        </div>
        {server === null ? (
          <p className="text-meta text-ink-3">loading…</p>
        ) : showRows.length === 0 ? (
          <p className="text-meta text-ink-2">Nothing from this show is downloaded anymore.</p>
        ) : (
          [...seasons.entries()].map(([season, eps]) => (
            <section key={season ?? "none"} className="mb-8">
              {seasons.size > 1 || season != null ? (
                <h2 className="mb-3 font-display text-section font-bold">{season == null ? "Movies" : season === 0 ? "Specials" : `Season ${season}`}</h2>
              ) : null}
              <ul className="flex flex-col gap-3">
                {eps.map((r) => (
                  <li key={r.id} className="panel flex items-center gap-2 rounded-panel p-3 pr-3">
                    <button
                      className="group flex min-w-0 flex-1 items-center gap-4 text-left disabled:cursor-default"
                      disabled={!r.local}
                      onClick={() => play(r)}
                      aria-label={r.local ? `Play ${epLabel(r)}` : undefined}
                    >
                      <span className="relative shrink-0 transition-transform duration-200 ease-snap group-enabled:group-active:scale-[0.97]">
                        <Art url={r.info.backdropUrl ?? r.info.posterUrl} wide />
                        {r.local && <PlayOverlay />}
                        <WatchedBar p={progress[r.info.mediaItemId]} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-2 block text-meta font-bold leading-snug text-ink">{epLabel(r)}</span>
                        {status(r)}
                      </span>
                    </button>
                    {actions(r)}
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
        {online && (
          <div className="mt-2 flex justify-center">
            <button className="btn btn-ghost" onClick={() => navigate(paths.detail(seriesId))}>
              <Icon name="plus" className="h-4 w-4" />
              Download more episodes
            </button>
          </div>
        )}
      </div>
    );
  }

  // ── top level ─────────────────────────────────────────────────────────────
  return (
    <div className="mx-auto min-h-screen max-w-[900px] px-6 pb-24 pt-28">
      <div className="mb-8 flex flex-col gap-1.5">
        <h1 className="font-display text-title font-bold">Downloads</h1>
        <div className="mt-2">
          <StorageLine refresh={tick} />
        </div>
        <Overall activity={activity} online={online} />
        {installAdviceApplies() && (
          <button
            className="self-start text-small font-medium text-ink-3 underline decoration-line underline-offset-2 hover:text-wii-deep"
            onClick={() => openInstallPrompt()}
          >
            Add hokago to your Home Screen so iOS keeps these
          </button>
        )}
      </div>
      {error && <p className="mb-5 rounded-2xl bg-accent/10 px-4 py-2.5 text-small font-semibold text-accent">{error}</p>}
      {server === null ? (
        <p className="text-meta text-ink-3">loading…</p>
      ) : rows.length === 0 ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-meta text-ink-2">Movies and episodes you download show up here, and play without a connection.</p>
          {online && (
            <button className="btn btn-ghost" onClick={() => navigate(paths.home())}>
              Find something to download
            </button>
          )}
        </div>
      ) : (
        <ul className="flex flex-col gap-3">
          {topGroups.map(([key, rs]) => {
            const first = rs[0];
            if (!first.info.seriesId) {
              return (
                <li key={key} className="panel flex items-center gap-2 rounded-panel p-3 pr-3">
                  <button
                    className="group flex min-w-0 flex-1 items-center gap-4 text-left disabled:cursor-default"
                    disabled={!first.local}
                    onClick={() => play(first)}
                    aria-label={first.local ? `Play ${first.info.title}` : undefined}
                  >
                    <span className="relative shrink-0 transition-transform duration-200 ease-snap group-enabled:group-active:scale-[0.97]">
                      <Art url={first.info.posterUrl} />
                      {first.local && <PlayOverlay small />}
                      <WatchedBar p={progress[first.info.mediaItemId]} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-meta font-bold text-ink">{first.info.title}</span>
                      {first.info.subtitle && <span className="block truncate text-small font-semibold text-ink-2">{first.info.subtitle}</span>}
                      {status(first)}
                    </span>
                  </button>
                  {actions(first)}
                </li>
              );
            }
            const saved = rs.filter((r) => r.local);
            const busy = rs.filter((r) => activity[r.id]?.phase === "building" || activity[r.id]?.phase === "saving").length;
            const size = saved.reduce((n, r) => n + (r.local?.sizeBytes ?? 0), 0);
            return (
              <li key={key}>
                <button
                  className="panel flex w-full items-center gap-4 rounded-panel p-3 pr-5 text-left transition-transform duration-200 ease-snap hover:-translate-y-0.5"
                  onClick={() => {
                    s.select();
                    navigate(paths.downloads(key));
                  }}
                >
                  <Art url={first.info.posterUrl ?? first.info.backdropUrl} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-meta font-bold text-ink">{first.info.title}</div>
                    <div className="mt-0.5 truncate text-small tabular-nums text-ink-3">
                      {rs.length} {rs.length === 1 ? "episode" : "episodes"}
                      {size > 0 && <> · {fmtBytes(size)}</>}
                      {busy > 0 && <> · {busy} downloading</>}
                    </div>
                  </div>
                  <Icon name="next" className="h-4 w-4 text-ink-3" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {rows.length > 1 && (
        <div className="mt-6 flex justify-end">
          <button
            className="flex items-center gap-2 rounded-full px-3 py-2 text-small font-semibold text-ink-3 transition-colors hover:bg-accent/10 hover:text-accent"
            onClick={() => void removeAll()}
          >
            <Icon name="trash" className="h-4 w-4" />
            Remove all downloads
          </button>
        </div>
      )}
    </div>
  );
}
