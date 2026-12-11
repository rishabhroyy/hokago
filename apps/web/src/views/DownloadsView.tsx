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
  QUEUED: "queued",
  PROCESSING: "preparing…",
  READY: "ready",
  FAILED: "failed",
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
      {fmtBytes(est.usage)} used{free !== null && <> · ~{fmtBytes(free)} available</>}
    </span>
  );
}

function ProgressBar({ a }: { a: DownloadActivity }) {
  const pct = a.total > 0 ? Math.min(100, Math.round((a.received / a.total) * 100)) : 0;
  return (
    <span className="mt-1.5 flex items-center gap-2">
      <span className="h-1.5 w-full max-w-[220px] overflow-hidden rounded-full bg-line">
        <span className="block h-full bg-wii-deep transition-all" style={{ width: `${pct}%` }} />
      </span>
      <span className="font-mono text-kicker text-ink-3">
        {pct}% · {fmtBytes(a.received)} / {fmtBytes(a.total)}
      </span>
    </span>
  );
}

export function DownloadsView() {
  const { navigate } = useRouter();
  const s = useWiiSound();
  const profileId = useProfileId();
  const activity = useDownloadActivity();
  const [server, setServer] = useState<DownloadInfo[] | null>(null);
  const [serverDown, setServerDown] = useState(false);
  const [local, setLocal] = useState<OfflineEntry[]>(() => offlineEntries());
  const [titles, setTitles] = useState<Record<string, string>>({});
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
        setTitles((t) => ({ ...t, [id]: item?.title ?? "Untitled" }));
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
        title: detail?.title ?? titles[d.mediaItemId] ?? "Download",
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
      <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-title font-bold">Downloads</h1>
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn btn-ghost" onClick={() => navigate(paths.offline())}>
            <Icon name="wifi-off" className="h-4 w-4" />
            Offline library
          </button>
          {rows.length > 0 && (
            <button className="btn btn-ghost" onClick={() => void removeAll()}>
              <Icon name="trash" className="h-4 w-4" />
              Remove all
            </button>
          )}
        </div>
      </div>
      <div className="mb-8 flex flex-col gap-1">
        <div className="font-mono text-kicker uppercase tracking-[0.1em] text-ink-3">
          <StorageLine refresh={storageTick} />
        </div>
        {iosAdvice && (
          <button
            className="self-start text-small font-medium text-ink-3 underline decoration-line underline-offset-2 hover:text-wii-deep"
            onClick={() => openInstallPrompt()}
          >
            Kept while you open hokago at least weekly
          </button>
        )}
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
            const title = r.local?.title ?? titles[r.mediaItemId] ?? "…";
            const quality = r.local?.quality ?? (d ? qualityOfRow(d) : null);
            return (
              <li key={r.id} className="panel flex items-center gap-4 rounded-[22px] px-5 py-4">
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-paper ring-1 ring-line max-[520px]:hidden">
                  <Icon name="download" className="h-5 w-5 text-wii-deep" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-meta font-bold text-ink">
                    {title}
                    {r.local?.subtitle && <span className="font-semibold text-ink-2"> · {r.local.subtitle}</span>}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 whitespace-nowrap font-mono text-kicker uppercase tracking-[0.1em] text-ink-3">
                    {quality && <span>{quality}</span>}
                    {a ? (
                      <>
                        <span>·</span>
                        <span>{a.phase === "building" ? "server is preparing…" : a.phase === "saving" ? "saving…" : "stopped"}</span>
                      </>
                    ) : r.local ? (
                      <>
                        <span>·</span>
                        <span>{fmtBytes(r.local.sizeBytes)}</span>
                        <span className="normal-case tracking-normal text-wii-deep">
                          · {d ? "saved to this device" : "kept on this device only"}
                        </span>
                      </>
                    ) : d ? (
                      <>
                        <span>·</span>
                        <span>{STATUS_LABEL[d.status]}</span>
                        <span>·</span>
                        <span>{fmtBytes(d.sizeBytes)}</span>
                      </>
                    ) : null}
                  </div>
                  {a?.phase === "saving" && <ProgressBar a={a} />}
                  {a?.phase === "error" && a.error && <div className="mt-1 text-kicker text-accent">{a.error}</div>}
                  {!a && d?.status === "FAILED" && d.error && (
                    <div className="mt-1 truncate text-kicker text-accent">{d.error}</div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {a && a.phase !== "error" ? (
                    <button
                      className="btn btn-ghost"
                      onClick={() => {
                        s.select();
                        void cancelDownload(r.id).then(load);
                      }}
                    >
                      <Icon name="x" className="h-4 w-4" />
                      Cancel
                    </button>
                  ) : a?.phase === "error" && isPending(r.id) ? (
                    <button className="btn btn-ghost" onClick={() => retryDownload(r.id)}>
                      <Icon name="refresh" className="h-4 w-4" />
                      Resume
                    </button>
                  ) : r.local ? (
                    <button className="btn btn-primary" onClick={() => navigate(paths.offlineWatch(r.id, r.local!.profileId ?? profileId ?? "dev"))}>
                      <Icon name="play" className="h-4 w-4" />
                      Play
                    </button>
                  ) : d?.status === "READY" ? (
                    <button
                      className="btn btn-primary"
                      onClick={() => {
                        s.select();
                        void adoptServerDownload(d, profileId);
                      }}
                    >
                      <Icon name="download" className="h-4 w-4" />
                      Save to this device
                    </button>
                  ) : d?.status === "FAILED" ? (
                    <button className="btn btn-ghost" onClick={() => void retryFailed(d)}>
                      <Icon name="refresh" className="h-4 w-4" />
                      Retry
                    </button>
                  ) : null}
                  <button
                    className="icobtn flex h-9 w-9 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-accent/10 hover:text-accent"
                    title="Remove download"
                    onClick={() => {
                      s.select();
                      void removeDownload(r.id).then(load);
                    }}
                  >
                    <Icon name="trash" className="h-4 w-4" />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
