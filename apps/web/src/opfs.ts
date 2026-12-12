/**
 * Main-thread side of browser downloads on OPFS (Origin Private File
 * System). Writes go through the dedicated worker (opfs-worker.ts); reads
 * happen here — getFile() hands back a disk-backed File, so playback is a
 * plain object URL with full seeking and no copy into memory.
 *
 * The worker asks for a token before every chunk; this side answers from the
 * live session (ensureAccessToken refreshes when the 15-minute JWT is close
 * to expiry, `force` after a 401). That's what lets a multi-hour download
 * run past any single token's lifetime.
 */
import { ensureAccessToken, forceRefreshAccessToken } from "./api-client";
import type { FileSpec, StopKind, ToMain, ToWorker } from "./opfs-protocol";

export type { FileSpec, StopKind };

export type SaveEvent =
  | { type: "progress"; received: number; total: number }
  | { type: "done"; files: { name: string; size: number }[] }
  | { type: "error"; kind: StopKind; message: string };

let worker: Worker | null = null;
let reqSeq = 0;
const acks = new Map<number, () => void>();
const listeners = new Map<string, (e: SaveEvent) => void>();

export function opfsSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.storage?.getDirectory === "function" &&
    typeof Worker !== "undefined"
  );
}

function send(msg: ToWorker): void {
  getWorker().postMessage(msg);
}

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./opfs-worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (e: MessageEvent<ToMain>) => {
    const msg = e.data;
    switch (msg.type) {
      case "token-request":
        void (msg.force ? forceRefreshAccessToken() : ensureAccessToken())
          .catch(() => null)
          .then((token) => send({ type: "token", reqId: msg.reqId, token }));
        return;
      case "ack":
        acks.get(msg.reqId)?.();
        acks.delete(msg.reqId);
        return;
      case "progress":
        listeners.get(msg.downloadId)?.({ type: "progress", received: msg.received, total: msg.total });
        return;
      case "done":
      case "error": {
        const l = listeners.get(msg.downloadId);
        listeners.delete(msg.downloadId);
        l?.(msg.type === "done" ? { type: "done", files: msg.files } : { type: "error", kind: msg.kind, message: msg.message });
        return;
      }
    }
  };
  // A worker that fails to load or crashes would leave removals waiting on
  // acks forever and rows stuck in "saving": settle everything and start a
  // fresh worker on the next call (downloads resume from bytes on disk).
  worker.onerror = worker.onmessageerror = () => {
    worker?.terminate();
    worker = null;
    for (const done of acks.values()) done();
    acks.clear();
    const stuck = [...listeners.values()];
    listeners.clear();
    for (const l of stuck) l({ type: "error", kind: "other", message: "the download stopped unexpectedly — tap retry" });
  };
  return worker;
}

/** Start (or resume) writing a download's files. Events stream to `onEvent` until done/error. */
export function saveFiles(downloadId: string, files: FileSpec[], onEvent: (e: SaveEvent) => void): void {
  listeners.set(downloadId, onEvent);
  send({ type: "save", downloadId, files });
}

function request(build: (reqId: number) => ToWorker): Promise<void> {
  const reqId = ++reqSeq;
  return new Promise((resolve) => {
    acks.set(reqId, resolve);
    send(build(reqId));
  });
}

/** Stop any in-flight write and delete the download's files (cancel and remove are the same thing on disk). */
export function removeFiles(downloadId: string): Promise<void> {
  listeners.delete(downloadId);
  return request((reqId) => ({ type: "remove", reqId, downloadId }));
}

/** Stop an in-flight write but keep what's on disk (pause). */
export function stopFiles(downloadId: string): Promise<void> {
  listeners.delete(downloadId);
  return request((reqId) => ({ type: "stop", reqId, downloadId }));
}

export function removeAllFiles(): Promise<void> {
  listeners.clear();
  return request((reqId) => ({ type: "removeAll", reqId }));
}

// ── reads ───────────────────────────────────────────────────────────────────

type IterableDir = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

async function downloadsDir(): Promise<IterableDir | null> {
  if (!opfsSupported()) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return (await root.getDirectoryHandle("downloads", { create: true })) as IterableDir;
  } catch {
    return null;
  }
}

/**
 * Every download directory in OPFS with the bytes it holds (partials included).
 * Throws when OPFS can't be opened: an empty list would read as "every
 * download is gone" and reconciliation would delete the user's files.
 */
export async function listLocal(): Promise<{ downloadId: string; bytes: number }[]> {
  const dir = await downloadsDir();
  if (!dir) throw new Error("OPFS unavailable");
  const out: { downloadId: string; bytes: number }[] = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== "directory") continue;
    let bytes = 0;
    for await (const [, f] of (handle as IterableDir).entries()) {
      if (f.kind === "file") bytes += await (f as FileSystemFileHandle).getFile().then((x) => x.size, () => 0);
    }
    out.push({ downloadId: name, bytes });
  }
  return out;
}

export async function localFile(downloadId: string, name: string): Promise<File | null> {
  const dir = await downloadsDir();
  if (!dir) return null;
  try {
    const sub = await dir.getDirectoryHandle(downloadId);
    return await (await sub.getFileHandle(name)).getFile();
  } catch {
    return null;
  }
}

// ── storage budget ──────────────────────────────────────────────────────────

export async function storageEstimate(): Promise<{ usage?: number; quota?: number }> {
  try {
    return (await navigator.storage?.estimate?.()) ?? {};
  } catch {
    return {};
  }
}

/** Ask the browser not to evict our storage under pressure. Best-effort; the answer is the browser's call. */
export async function requestPersistence(): Promise<boolean> {
  try {
    if (await navigator.storage?.persisted?.()) return true;
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
