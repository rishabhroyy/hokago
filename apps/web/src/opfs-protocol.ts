/** Messages between the main thread (opfs.ts) and the OPFS download worker (opfs-worker.ts). */

export interface FileSpec {
  /** File name inside `downloads/<downloadId>/` (flat — no subdirectories). */
  name: string;
  /** Same-origin URL of the artifact file. */
  url: string;
  /** Media supports HTTP Range (resumable, chunked); sidecars are fetched whole. */
  ranged: boolean;
  /** Size the server reported, when known — used for progress and resume sanity. */
  expectedSize: number | null;
}

export type StopKind = "quota" | "auth" | "gone" | "network" | "other";

export type ToWorker =
  | { type: "save"; downloadId: string; files: FileSpec[] }
  | { type: "remove"; reqId: number; downloadId: string }
  | { type: "stop"; reqId: number; downloadId: string }
  | { type: "removeAll"; reqId: number }
  | { type: "token"; reqId: number; token: string | null };

export type ToMain =
  | { type: "token-request"; reqId: number; force: boolean }
  | { type: "progress"; downloadId: string; received: number; total: number }
  | { type: "done"; downloadId: string; files: { name: string; size: number }[] }
  | { type: "error"; downloadId: string; kind: StopKind; message: string }
  | { type: "ack"; reqId: number };
