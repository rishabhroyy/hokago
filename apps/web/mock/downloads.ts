// Mock download pipeline for `pnpm dev:web:mock`: in-memory Download rows
// that go QUEUED → READY after a couple of polls, an artifact manifest, and a
// media endpoint with real HTTP Range support (throttled, so progress, cancel
// and resume-after-reload are all observable). The bytes are synthetic unless
// HOKAGO_MOCK_MEDIA points at a real mp4, in which case offline playback works
// end to end too.
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

interface Row {
  id: string;
  mediaItemId: string;
  mediaFileId: string;
  deviceId: string;
  variant: "original" | "transcode";
  targetHeight: number | null;
  subtitleTrackIds: string[];
  polls: number;
  createdAt: string;
}

const rows = new Map<string, Row>();
let seq = 0;

const realMedia = process.env.HOKAGO_MOCK_MEDIA && existsSync(process.env.HOKAGO_MOCK_MEDIA) ? readFileSync(process.env.HOKAGO_MOCK_MEDIA) : null;
const media = realMedia ?? Buffer.alloc(48 * 1024 * 1024, 7);
const SRT = "1\n00:00:01,000 --> 00:00:04,000\nhokago mock subtitle\n";

const info = (r: Row) => ({
  id: r.id,
  mediaItemId: r.mediaItemId,
  mediaFileId: r.mediaFileId,
  deviceId: r.deviceId,
  variant: r.variant,
  targetHeight: r.targetHeight,
  targetBitrateKbps: null,
  subtitleTrackIds: r.subtitleTrackIds,
  status: r.polls >= 2 ? "READY" : r.polls >= 1 ? "PROCESSING" : "QUEUED",
  sizeBytes: r.polls >= 2 ? media.length : null,
  error: null,
  createdAt: r.createdAt,
  updatedAt: r.createdAt,
});

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Handles /downloads* — returns false for anything else. */
export async function mockDownloads(req: IncomingMessage, res: ServerResponse, p: string, query: URLSearchParams): Promise<boolean> {
  const json = (status: number, data: unknown) => {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(data));
    return true;
  };

  if (p === "/downloads" && req.method === "POST") {
    const b = await body(req);
    const variant = (b.variant ?? {}) as { kind?: string; maxHeight?: number };
    const row: Row = {
      id: `dl-${++seq}-${Date.now().toString(36)}`,
      mediaItemId: String(b.mediaItemId),
      mediaFileId: String(b.mediaFileId),
      deviceId: String(b.deviceId),
      variant: variant.kind === "original" ? "original" : "transcode",
      targetHeight: variant.maxHeight ?? null,
      subtitleTrackIds: (b.subtitleTrackIds as string[] | undefined) ?? [],
      polls: 0,
      createdAt: new Date().toISOString(),
    };
    rows.set(row.id, row);
    return json(201, info(row));
  }
  if (p === "/downloads" && req.method === "GET") {
    const deviceId = query.get("deviceId");
    return json(200, [...rows.values()].filter((r) => !deviceId || r.deviceId === deviceId).reverse().map(info));
  }

  const m = p.match(/^\/downloads\/([^/]+)(\/artifact(?:\/(media|subtitles\/[^/]+))?)?$/);
  if (!m) return false;
  const row = rows.get(m[1]);
  if (!row) return json(404, { error: "download not found" });

  if (!m[2]) {
    if (req.method === "DELETE") {
      rows.delete(row.id);
      return json(200, { revoked: true });
    }
    row.polls++;
    return json(200, info(row));
  }
  if (row.polls < 2) return json(404, { error: "download not ready" });
  if (!m[3]) {
    return json(200, {
      media: { filename: "media.mp4", sizeBytes: media.length, url: `/downloads/${row.id}/artifact/media` },
      subtitles: row.subtitleTrackIds.map((t) => ({ trackId: t, filename: `subtitle-${t}.srt`, format: "SRT", lang: "eng", url: `/downloads/${row.id}/artifact/subtitles/${t}` })),
      fonts: [],
    });
  }
  if (m[3].startsWith("subtitles/")) {
    res.setHeader("Content-Type", "application/x-subrip");
    res.end(SRT);
    return true;
  }

  // media: honor Range like fastify-static does, slowly enough to watch
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  await new Promise((r) => setTimeout(r, Number(process.env.HOKAGO_MOCK_THROTTLE_MS ?? 1200)));
  res.setHeader("Content-Type", "video/mp4");
  res.setHeader("Accept-Ranges", "bytes");
  if (!range) {
    res.setHeader("Content-Length", media.length);
    res.end(media);
    return true;
  }
  const start = Number(range[1]);
  const end = Math.min(media.length - 1, range[2] ? Number(range[2]) : media.length - 1);
  if (start >= media.length) {
    res.statusCode = 416;
    res.setHeader("Content-Range", `bytes */${media.length}`);
    res.end();
    return true;
  }
  res.statusCode = 206;
  res.setHeader("Content-Range", `bytes ${start}-${end}/${media.length}`);
  res.setHeader("Content-Length", end - start + 1);
  res.end(media.subarray(start, end + 1));
  return true;
}
