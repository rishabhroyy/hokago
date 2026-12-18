/**
 * The OPFS download writer — a dedicated Web Worker, because
 * createSyncAccessHandle() (the one OPFS write path every engine ships,
 * Safari included) only exists off the main thread.
 *
 * Layout: OPFS `downloads/<downloadId>/<file>`. A partial file IS the resume
 * bookkeeping: on (re)start each file's current size is where the next
 * HTTP Range begins, so a dropped connection, a closed tab or a reload all
 * resume from the last byte written. Media is fetched in CHUNK_BYTES ranges,
 * each with a token freshly handed over by the main thread (it owns the
 * refresh token) — a multi-GB download never outlives a 15-minute JWT.
 *
 * Cancel and remove delete the whole download directory; a QuotaExceededError
 * also deletes the partial (it can't finish, and holding the bytes only makes
 * the device fuller).
 */
import { MAX_RETRIES, interpretRangeResponse, nextRange, retryDelayMs } from "./download-logic";
import type { FileSpec, ToMain, ToWorker } from "./opfs-protocol";

// Sync access handle: in lib.webworker, not lib.dom (which this project
// compiles under). Older Safari returned promises from these methods —
// every call is awaited, which is a no-op on the synchronous versions.
interface SyncHandle {
  getSize(): number | Promise<number>;
  truncate(size: number): void | Promise<void>;
  write(buf: Uint8Array, opts: { at: number }): number | Promise<number>;
  flush(): void | Promise<void>;
  close(): void | Promise<void>;
}
type SyncCapableFileHandle = FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncHandle> };

const ctx = self as unknown as {
  postMessage(msg: ToMain): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
};

const post = (msg: ToMain) => ctx.postMessage(msg);

// ── tokens from the main thread ─────────────────────────────────────────────
let tokenSeq = 0;
const tokenWaiters = new Map<number, (token: string | null) => void>();
function requestToken(force: boolean): Promise<string | null> {
  const reqId = ++tokenSeq;
  return new Promise((resolve) => {
    tokenWaiters.set(reqId, resolve);
    post({ type: "token-request", reqId, force });
  });
}

// ── storage ─────────────────────────────────────────────────────────────────
async function downloadsRoot(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("downloads", { create: true });
}

async function removeDir(downloadId: string): Promise<void> {
  const root = await downloadsRoot();
  await root.removeEntry(downloadId, { recursive: true }).catch(() => {});
}

class StopError extends Error {
  constructor(
    message: string,
    readonly kind: "quota" | "auth" | "gone" | "network" | "other",
  ) {
    super(message);
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });

function isQuota(err: unknown): boolean {
  return err instanceof DOMException && err.name === "QuotaExceededError";
}

// ── one file ────────────────────────────────────────────────────────────────
async function writeBody(
  h: SyncHandle,
  body: ReadableStream<Uint8Array>,
  from: number,
  onBytes: (written: number) => void,
): Promise<number> {
  let written = from;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await h.write(value, { at: written });
      written += value.byteLength;
      onBytes(written);
    }
  } finally {
    // Whatever arrived before a drop is real progress — keep it on disk.
    await h.flush();
    reader.releaseLock();
  }
  return written;
}

async function fetchFile(
  dir: FileSystemDirectoryHandle,
  spec: FileSpec,
  signal: AbortSignal,
  onBytes: (written: number) => void,
): Promise<number> {
  const fh = (await dir.getFileHandle(spec.name, { create: true })) as SyncCapableFileHandle;
  const h = await fh.createSyncAccessHandle();
  try {
    let written = await h.getSize();
    let total = spec.expectedSize;
    if (total !== null && written > total) {
      await h.truncate(0);
      written = 0;
    }
    onBytes(written);
    let attempt = 0;
    let forceToken = false;
    let authRetried = false;

    for (;;) {
      // Sidecars (subtitles, fonts) are small and served without Range
      // support: always fetched whole.
      const range = spec.ranged ? nextRange(written, total) : written > 0 && total !== null && written === total ? null : "whole";
      if (range === null) break;
      signal.throwIfAborted();
      const token = await requestToken(forceToken);
      forceToken = false;
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (range !== "whole") headers.Range = range;

      let res: Response;
      try {
        res = await fetch(spec.url, { headers, signal, cache: "no-store" });
      } catch (err) {
        if (signal.aborted) throw err;
        if (++attempt > MAX_RETRIES) throw new StopError("connection lost — resume when you're back online", "network");
        await sleep(retryDelayMs(attempt), signal);
        continue;
      }

      const act = range === "whole"
        ? res.ok ? ({ action: "restart" } as const) : interpretRangeResponse(res.status, null, 0)
        : interpretRangeResponse(res.status, res.headers.get("Content-Range"), written, spec.expectedSize);

      if (act.action === "auth") {
        await res.body?.cancel().catch(() => {});
        if (authRetried) throw new StopError("signed out — sign in again to finish this download", "auth");
        authRetried = true;
        forceToken = true;
        continue;
      }
      if (act.action === "error") {
        await res.body?.cancel().catch(() => {});
        if (act.retryable && ++attempt <= MAX_RETRIES) {
          await sleep(retryDelayMs(attempt), signal);
          continue;
        }
        throw new StopError(act.message, res.status === 404 ? "gone" : "other");
      }
      if (act.action === "complete") {
        await res.body?.cancel().catch(() => {});
        total = written;
        break;
      }
      if (act.action === "discard") {
        await res.body?.cancel().catch(() => {});
        await h.truncate(0);
        written = 0;
        total = spec.expectedSize;
        onBytes(0);
        if (++attempt > MAX_RETRIES) throw new StopError("the file keeps changing on the server — try again later", "other");
        continue;
      }
      if (!res.body) throw new StopError("empty response from the server", "other");

      const from = act.action === "restart" || act.action === "rewind" ? 0 : written;
      if (act.action === "rewind") {
        await h.truncate(0);
        written = 0;
        total = act.total ?? total;
      } else if (act.action === "restart") {
        await h.truncate(0);
        written = 0;
        const len = Number(res.headers.get("Content-Length"));
        if (Number.isFinite(len) && len > 0) total = len;
      } else if (act.total !== null) {
        total = act.total;
      }
      try {
        written = await writeBody(h, res.body, from, onBytes);
      } catch (err) {
        if (isQuota(err) || signal.aborted) throw err;
        written = await h.getSize();
        if (++attempt > MAX_RETRIES) throw new StopError("connection lost — resume when you're back online", "network");
        await sleep(retryDelayMs(attempt), signal);
        continue;
      }
      attempt = 0;
      authRetried = false;
      // A whole-body fetch (sidecar, or the server ignored Range) is the file.
      if (act.action === "restart") {
        total = written;
        if (!spec.ranged) break;
      }
    }
    return written;
  } finally {
    await h.close();
  }
}

// ── jobs ────────────────────────────────────────────────────────────────────
const jobs = new Map<string, { controller: AbortController; done: Promise<void> }>();

async function runSave(downloadId: string, files: FileSpec[], controller: AbortController): Promise<void> {
  const signal = controller.signal;
  try {
    const root = await downloadsRoot();
    const dir = await root.getDirectoryHandle(downloadId, { create: true });
    const progressTotal = files.reduce((n, f) => n + (f.expectedSize ?? 0), 0);
    const doneBytes = new Map<string, number>();
    let lastPost = 0;
    const report = (force = false) => {
      const now = Date.now();
      if (!force && now - lastPost < 250) return;
      lastPost = now;
      let received = 0;
      for (const v of doneBytes.values()) received += v;
      post({ type: "progress", downloadId, received, total: Math.max(progressTotal, received) });
    };
    const sizes: { name: string; size: number }[] = [];
    for (const spec of files) {
      const size = await fetchFile(dir, spec, signal, (w) => {
        doneBytes.set(spec.name, w);
        report();
      });
      doneBytes.set(spec.name, size);
      sizes.push({ name: spec.name, size });
    }
    report(true);
    post({ type: "done", downloadId, files: sizes });
  } catch (err) {
    if (signal.aborted) {
      // cancel/remove: the requester deletes the directory once we've let go of the handles
      return;
    }
    if (isQuota(err)) {
      await removeDir(downloadId);
      post({ type: "error", downloadId, kind: "quota", message: "Not enough space on this device — the partial download was removed." });
      return;
    }
    const kind = err instanceof StopError ? err.kind : "other";
    const message = err instanceof Error ? err.message : "download failed";
    post({ type: "error", downloadId, kind, message });
  }
}

async function stopJob(downloadId: string): Promise<void> {
  const job = jobs.get(downloadId);
  if (!job) return;
  job.controller.abort(new DOMException("cancelled", "AbortError"));
  await job.done.catch(() => {});
}

ctx.onmessage = (e) => {
  const msg = e.data;
  switch (msg.type) {
    case "token": {
      tokenWaiters.get(msg.reqId)?.(msg.token);
      tokenWaiters.delete(msg.reqId);
      return;
    }
    case "save": {
      const prev = jobs.get(msg.downloadId);
      if (prev && !prev.controller.signal.aborted) return; // already running — progress keeps flowing
      const controller = new AbortController();
      // A just-paused job may still hold the file handle: start after it lets go.
      // Every tab has its own worker: a cross-tab lock per download keeps two
      // tabs (or a reload's new page while the old one lets go) from writing
      // the same files — the second waits, then resumes from what's on disk.
      const locked = (): Promise<void> =>
        navigator.locks
          .request(`hokago-download:${msg.downloadId}`, { signal: controller.signal }, () => runSave(msg.downloadId, msg.files, controller))
          .then(
            () => {},
            (err: unknown) => {
              if (!controller.signal.aborted) throw err;
            },
          );
      const done = (prev ? prev.done.catch(() => {}) : Promise.resolve()).then(locked).finally(() => {
        if (jobs.get(msg.downloadId)?.controller === controller) jobs.delete(msg.downloadId);
      });
      jobs.set(msg.downloadId, { controller, done });
      return;
    }
    case "remove": {
      void (async () => {
        await stopJob(msg.downloadId);
        await removeDir(msg.downloadId);
        post({ type: "ack", reqId: msg.reqId });
      })();
      return;
    }
    case "stop": {
      // Pause: let go of the job, keep its bytes — a later save resumes via Range.
      void stopJob(msg.downloadId).then(() => post({ type: "ack", reqId: msg.reqId }));
      return;
    }
    case "removeAll": {
      void (async () => {
        await Promise.all([...jobs.keys()].map(stopJob));
        const root = await navigator.storage.getDirectory();
        await root.removeEntry("downloads", { recursive: true }).catch(() => {});
        post({ type: "ack", reqId: msg.reqId });
      })();
      return;
    }
  }
};
