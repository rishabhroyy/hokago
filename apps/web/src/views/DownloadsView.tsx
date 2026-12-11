import { useCallback, useEffect, useState } from "react";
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
  qualityOfRow,
  reconcileDownloads,
  removeAllDownloads,
  removeDownload,
  retryDownload,
  startDownload,
  useDownloadActivity,
  type DownloadActivity,
} from "../downloads";
import { fmtBytes } from "../download-logic";
import { installAdviceApplies, openInstallPrompt } from "../install-prompt";
import { offlineEntries, type OfflineEntry } from "../offline";
import { storageEstimate } from "../opfs";
import { paths, useRouter } from "../router";
import { Icon } from "../ui/icons";
import { useWiiSound } from "../ui/useWiiSound";

const STATUS_LABEL: Record<DownloadInfo["status"], string> = {
  QUEUED: "Waiting for the server…",
  PROCESSING: "Preparing on the server…",
  READY: "Ready",
  FAILED: "Failed",
};

/** One row: a server download for this device, a local copy, or both. */
interface Row {
  id: string;
  mediaItemId: string;
  server: DownloadInfo | null;
  local: OfflineEntry | null;
}

function StorageLine({ refresh }: { refresh: number }) {
  const [est, setEst] = useState<{ usage?: number; quota?: number } | null>(null);
  useEffect(() => {
    void storageEstimate().then(setEst);
  }, [refresh]);
  if (!est || est.usage === undefined) return null;
  const free = est.quota !== undefined ? Math.max(0, est.quota - est.usage) : null;
  return (
    <span>
      {fmtBytes(est.usage)} used{free !== null && <> · {fmtBytes(free)} free</>}
    </span>
  );
}

function ProgressBar({ a }: { a: DownloadActivity }) {
  const pct = a.total > 0 ? Math.min(100, Math.round((a.received / a.total) * 100)) : 0;
  return (
    <span className="mt-2.5 block h-1.5 w-full overflow-hidden rounded-full bg-line">
      <span className="block h-full rounded-full bg-wii-deep transition-[width] duration-500 ease-smooth" style={{ width: `${pct}%` }} />
    </span>
  );
}

/** One quiet line under the title: what it is and where it stands. */
function caption(r: Row, a: DownloadActivity | undefined, quality: string | null): { text: string; tone: "muted" | "good" | "bad" } {
  const q = quality ? `${quality} · ` : "";
  if (a?.phase === "building") return { text: `${q}Preparing on the server…`, tone: "muted" };
  if (a?.phase === "saving") {
    const pct = a.total > 0 ? Math.min(100, Math.round((a.received / a.total) * 100)) : 0;
    return { text: `Downloading ${pct}%${a.total > 0 ? ` · ${fmtBytes(a.received)} of ${fmtBytes(a.total)}` : ""}`, tone: "muted" };
  }
  if (a?.phase === "error") return { text: a.error ?? "Stopped", tone: "bad" };
  if (r.local) return { text: `${q}${fmtBytes(r.local.sizeBytes)}${r.server ? "" : " · only on this device"}`, tone: "good" };
  const d = r.server;
  if (!d) return { text: "", tone: "muted" };
  if (d.status === "FAILED") return { text: d.error ?? "The server couldn't prepare this", tone: "bad" };
  if (d.status === "READY") return { text: `${q}${fmtBytes(d.sizeBytes)} · Ready to save`, tone: "muted" };
  return { text: `${q}${STATUS_LABEL[d.status]}`, tone: "muted" };
}

export function DownloadsView() {
  const { navigate } = useRouter();
  const s = useWiiSound();
  const profileId = useProfileId();
  const activity = useDownloadActivity();
  const [server, setServer] = useState<DownloadInfo[] | null>(null);
  const [serverDown, setServerDown] = useState(false);
  const [local, setLocal] = useState<OfflineEntry[]>(() => offlineEntries());
  const [titles, setTitles] = useState<Record<string, { title: string; poster?: string }>>({});
  const [error, setError] = useState<string | null>(null);
  const [storageTick, setStorageTick] = useState(0);

  const load = useCallback(async () => {
    setLocal(offlineEntries());
    setStorageTick((t) => t + 1);
    const deviceId = getDeviceId() ?? (await ensureDeviceRegistered());
    if (!deviceId) {
      // Offline or signed out: only what's in this browser.
      setServer([]);
      setServerDown(true);
      await reconcileDownloads(null);
      return;
    }
    try {
      const { data, error } = await api.GET("/downloads", { params: { query: { deviceId } } });
      if (error || !data) throw new Error();
      const rows = data.map((d) => ({ ...d, createdAt: new Date(d.createdAt ?? Date.now()), updatedAt: new Date(d.updatedAt ?? Date.now()) }));
      setServer(rows);
      setServerDown(false);
      await reconcileDownloads(new Set(rows.map((r) => r.id)));
    } catch {
      setServer([]);
      setServerDown(true);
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

  useEffect(() => {
    if (!server) return;
    const missing = server.filter((d) => !(d.mediaItemId in titles)).map((d) => d.mediaItemId);
    for (const id of new Set(missing)) {
      void fetchMediaItemDetail(id, profileId ?? undefined).then((item) => {
        setTitles((t) => ({ ...t, [id]: { title: item?.title ?? "Untitled", poster: item?.posterUrl ?? undefined } }));
      });
    }
  }, [server, titles, profileId]);

  const rows: Row[] = [];
  const byId = new Map(local.map((e) => [e.downloadId, e]));
  for (const d of server ?? []) {
    rows.push({ id: d.id, mediaItemId: d.mediaItemId, server: d, local: byId.get(d.id) ?? null });
    byId.delete(d.id);
  }
  for (const e of byId.values()) rows.push({ id: e.downloadId, mediaItemId: e.mediaItemId, server: null, local: e });

  const retryFailed = async (d: DownloadInfo) => {
    s.select();
    setError(null);
    const detail = await fetchMediaItemDetail(d.mediaItemId, profileId ?? undefined);
    await removeDownload(d.id);
    const res = await startDownload({
      mediaItemId: d.mediaItemId,
      mediaFileId: d.mediaFileId,
      quality: qualityOfRow(d),
      subtitleTrackIds: d.subtitleTrackIds,
      meta: {
        profileId,
        title: detail?.title ?? titles[d.mediaItemId]?.title ?? "Download",
        kind: detail?.kind === "EPISODE" ? "EPISODE" : "MOVIE",
        posterUrl: detail?.posterUrl ?? undefined,
        backdropUrl: detail?.backdropUrl ?? undefined,
        durationMs: null,
      },
    });
    if ("error" in res) setError(res.error);
    void load();
  };

  const removeAll = async () => {
    if (!confirm("Remove every download from this device? They stay in your library on the server; you can download them again.")) return;
    s.select();
    await removeAllDownloads((server ?? []).map((d) => d.id));
    void load();
  };

  if (!canDownload()) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-8 text-center">
        <h1 className="font-display text-title font-bold">Downloads</h1>
        <p className="max-w-[420px] text-meta text-ink-2">
          This browser can't save downloads here. Downloads need a current browser and hokago opened over https (or on
          localhost).
        </p>
      </div>
    );
  }

  const iosAdvice = installAdviceApplies();

  return (
    <div className="mx-auto min-h-screen max-w-[900px] px-6 pb-24 pt-28">
      <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <h1 className="font-display text-title font-bold">Downloads</h1>
          <p className="text-meta text-ink-3">
            <StorageLine refresh={storageTick} />
          </p>
          {iosAdvice && (
            <button
              className="self-start text-small font-medium text-ink-3 underline decoration-line underline-offset-2 hover:text-wii-deep"
              onClick={() => openInstallPrompt()}
            >
              Kept while you open hokago at least weekly
            </button>
          )}
        </div>
      </div>
      {error && (
        <p className="mb-5 rounded-2xl bg-accent/10 px-4 py-2.5 text-small font-semibold text-accent">{error}</p>
      )}
      {serverDown && rows.length > 0 && (
        <p className="mb-5 text-small font-semibold text-ink-3">server unreachable — showing what's saved on this device</p>
      )}
      {server === null ? (
        <p className="text-meta text-ink-3">loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-meta text-ink-2">
          Nothing here yet — hit the download button on any movie or episode.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {rows.map((r) => {
            const d = r.server;
            const a = activity[r.id];
            const title = r.local?.title ?? titles[r.mediaItemId]?.title ?? "…";
            const poster = r.local?.posterUrl ?? titles[r.mediaItemId]?.poster;
            const quality = r.local?.quality ?? (d ? qualityOfRow(d) : null);
            const cap = caption(r, a, quality);
            const inFlight = a !== undefined && a.phase !== "error";
            return (
              <li key={r.id} className="panel flex items-center gap-4 rounded-panel p-3 pr-4">
                <button
                  className="relative h-[84px] w-14 shrink-0 overflow-hidden rounded-xl bg-paper ring-1 ring-line disabled:cursor-default"
                  disabled={!r.local}
                  aria-label={r.local ? `Play ${title}` : undefined}
                  onClick={() => r.local && navigate(paths.offlineWatch(r.id, r.local.profileId ?? profileId ?? "dev"))}
                >
                  <span className="absolute inset-0 flex items-center justify-center">
                    <Icon name="film" className="h-5 w-5 text-ink-3" />
                  </span>
                  {poster && (
                    <img
                      src={poster}
                      alt=""
                      loading="lazy"
                      className="relative h-full w-full object-cover"
                      onError={(e) => (e.currentTarget.style.display = "none")}
                    />
                  )}
                </button>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-meta font-bold text-ink">{title}</div>
                  {r.local?.subtitle && <div className="truncate text-small font-semibold text-ink-2">{r.local.subtitle}</div>}
                  <div
                    className={`mt-0.5 truncate text-small tabular-nums ${cap.tone === "bad" ? "font-semibold text-accent" : cap.tone === "good" ? "text-wii-deep" : "text-ink-3"}`}
                  >
                    {cap.text}
                  </div>
                  {a?.phase === "saving" && <ProgressBar a={a} />}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {inFlight ? null : a?.phase === "error" && isPending(r.id) ? (
                    <button className="btn btn-ghost max-sm:!px-3.5" onClick={() => retryDownload(r.id)}>
                      <Icon name="refresh" className="h-4 w-4" />
                      <span className="max-sm:sr-only">Resume</span>
                    </button>
                  ) : r.local ? (
                    <button
                      className="btn btn-primary max-sm:!px-3.5"
                      title="Play"
                      onClick={() => navigate(paths.offlineWatch(r.id, r.local!.profileId ?? profileId ?? "dev"))}
                    >
                      <Icon name="play" className="h-4 w-4" />
                      <span className="max-sm:sr-only">Play</span>
                    </button>
                  ) : d?.status === "READY" ? (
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
                  ) : d?.status === "FAILED" ? (
                    <button className="btn btn-ghost max-sm:!px-3.5" onClick={() => void retryFailed(d)}>
                      <Icon name="refresh" className="h-4 w-4" />
                      <span className="max-sm:sr-only">Retry</span>
                    </button>
                  ) : null}
                  {/* one secondary action: stop while in flight, remove otherwise */}
                  <button
                    className="icobtn flex h-10 w-10 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-accent/10 hover:text-accent"
                    title={inFlight ? "Cancel download" : "Remove download"}
                    aria-label={inFlight ? "Cancel download" : "Remove download"}
                    onClick={() => {
                      s.select();
                      void (inFlight ? cancelDownload(r.id) : removeDownload(r.id)).then(load);
                    }}
                  >
                    <Icon name={inFlight ? "x" : "trash"} className="h-4 w-4" />
                  </button>
                </div>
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
