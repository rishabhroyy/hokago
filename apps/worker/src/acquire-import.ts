/**
 * Materializes an external acquire-provider's stream into the library. A
 * registered provider only ever hands hokago JSON (search results, a
 * download's status) — it doesn't write into hokago's storage itself, so
 * this is what actually pulls the bytes and places them. Placement reuses
 * the exact same convention the built-in ani-cli import already
 * established (parseAnicliQuery + seasonTargetDir, from @hokago/queue) —
 * never a second, independently-invented rule for where a file goes.
 * Before that, it also checks whether this library already has a matching
 * show (@hokago/providers' findExistingSeries — the same shared matching
 * apps/api's acquire-routes.ts also uses for season/episode dedup, so "is
 * this the same show" is answered exactly one way everywhere) and places
 * under its existing canonical title/year instead of whatever this one
 * request's text happens to produce, so the same show arriving via a
 * different release/provider doesn't fork into a second near-duplicate
 * folder.
 *
 * No DB row backs this job — its own BullMQ job state is the only record,
 * deliberately, matching how lightweight the rest of the acquire-provider
 * work has stayed. attempts:1 (configured on the queue, in
 * apps/api/src/acquire-routes.ts): a failed transfer is terminal, never
 * silently re-driven.
 *
 * db/enqueueScan/scanSettleMs are injected rather than imported from
 * apps/worker/src/index.ts, which has heavy module-scope side effects
 * (a live DB connection, Redis, ffmpeg hardware probing, every other
 * queue/worker in the process) that make it unsuitable to import into a
 * test — this file has none of that, so it can be unit tested directly.
 */

import path from "node:path";
import { existsSync, createWriteStream } from "node:fs";
import { mkdir, rm, stat, rename, readdir } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

/**
 * Passes chunks through unchanged, calling onData for each -- a Transform
 * participates in the pipeline's own consumption (backpressure included),
 * unlike an `.on("data", ...)` listener attached alongside it. Attaching
 * "data" directly to a stream also being consumed by pipeline() switches it
 * to flowing mode and competes with pipeline's own reader for the same
 * bytes, which starves pipeline() of everything and hangs it forever --
 * this exists specifically to avoid that trap.
 */
class StallTracker extends Transform {
  constructor(private onData: () => void) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null, data?: Buffer) => void): void {
    this.onData();
    cb(null, chunk);
  }
}

import {
  parseAnicliQuery,
  isSeriesLikeTitle,
  seasonTargetDir,
  sanitizeFolder,
  type AcquireImportJobData,
  type Job,
} from "@hokago/queue";
import {
  acceptMatch,
  findExistingSeries,
  findSeriesByExternalIds,
  type ExistingSeriesDeps,
  type ExternalIdRef,
  type SeriesIdentityDeps,
} from "@hokago/providers";

export interface AcquireImportDeps extends ExistingSeriesDeps {
  db: ExistingSeriesDeps["db"] & {
    library: { findUnique: (args: { where: { id: string } }) => Promise<{ rootPath: string } | null> };
    /**
     * ExternalId store for the provider-identity fallback. Optional so
     * lightweight fakes (and jobs from before it existed) omit it — absent
     * means skip that path, never fail.
     */
    externalId?: SeriesIdentityDeps["db"]["externalId"];
  };
  enqueueScan: (libraryId: string, mode: "light" | "heavy", delayMs?: number) => Promise<void>;
  scanSettleMs: number;
  /**
   * Best-effort query → provider-identity resolution (AniList alias graph).
   * Injected (production wires the real one in apps/worker/src/index.ts)
   * so tests stay deterministic and offline — absent means skip the
   * identity fallback entirely and rely on string matching alone.
   */
  resolveIdentity?: (title: string, year: number | null) => Promise<ExternalIdRef[] | undefined>;
  /**
   * Best-effort canonical name for a show the library doesn't hold yet,
   * from the library's first-choice metadata provider. Consulted only
   * before creating a NEW series folder; absent or undefined keeps the
   * parsed title (offline is a non-event).
   */
  canonicalTitle?: (libraryId: string, title: string, year: number | null) => Promise<{ title: string; year: number | null } | undefined>;
  /** No bytes at all for this long (initial connect included) -- something's
   * actually stuck, not just slow -- aborts the transfer. Injectable so a
   * test can prove the behavior without a real 5-minute wait. Deliberately
   * NOT an overall-duration cap: a large file over a slow-but-progressing
   * connection can legitimately take much longer than this between its
   * first and last byte. */
  stallMs?: number;
}

// findExistingSeries itself now lives in @hokago/providers (the one shared
// implementation apps/api's acquire-routes.ts also calls for season/episode
// dedup) -- this file only ever consumed it for file placement, never
// defined the matching rule.

const EXT_BY_CONTENT_TYPE: Record<string, string> = {
  "video/x-matroska": "mkv",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/x-msvideo": "avi",
  "video/quicktime": "mov",
};

/** Strips any path component and anything but the safe characters sanitizeFolder allows, plus a dot so an extension survives. */
export function sanitizeAcquireFilename(name: string): string {
  return path.basename(name).replace(/[^a-zA-Z0-9 ._-]/g, "").trim().slice(0, 120) || "download";
}

/** RFC 6266 filename/filename* — provider-supplied, so always run through sanitizeAcquireFilename (path-traversal defense, not just cosmetic). */
export function acquireFilenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;]+)/i.exec(header);
  if (star) {
    try {
      return sanitizeAcquireFilename(decodeURIComponent(star[1]!.trim().replace(/^"|"$/, "").replace(/"$/, "")));
    } catch {
      // malformed percent-encoding -- fall through to the plain form below
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain ? sanitizeAcquireFilename(plain[1]!.trim()) : null;
}

export const acquireImportStagingDir = (libraryRoot: string, providerId: string, downloadId: string): string =>
  path.join(libraryRoot, ".acquire-staging", `${providerId}-${downloadId}`);

/** Split a trailing year off an on-disk series dirname ("Show (2011)" / "Show [2011]" / "Show 2011"). */
function splitDirnameYear(name: string): { title: string; year: number | null } {
  const m = /^(.*?)\s*[\(\[]?\s*((?:19|20)\d{2})\s*[\)\]]?\s*$/.exec(name);
  // Bare trailing digits that are not a 19/20xx year ("Show 12", Tucci-style
  // catalogue numbers) are part of the title, not a year.
  if (!m || m[1]!.trim() === "") return { title: name, year: null };
  return { title: m[1]!.trim(), year: Number(m[2]) };
}

/**
 * On-disk series folder for a title, or null when the library has no
 * directory for it. `sanitizeFolder` is lossy (drops `'`, `:`, `.` …), so a
 * folder derived from a canonical title need not equal the folder already
 * on disk ("Frieren Beyond Journeys End" vs "Frieren Beyond Journey's
 * End") — deriving blindly forks a near-duplicate show even when matching
 * itself succeeded. Reusing the actual directory keeps placement,
 * preview, and dedup pointed at the same show. Dotfiles (`.acquire-staging`)
 * and non-directories never match; best-effort (readdir faults → null).
 */
export async function resolveSeriesDirOnDisk(
  libraryRoot: string,
  title: string,
  year: number | null,
): Promise<string | null> {
  let entries;
  try {
    entries = await readdir(libraryRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  for (const name of dirs) {
    const split = splitDirnameYear(name);
    const query = { title: split.title, year: split.year ?? undefined, kind: "SERIES" as const };
    const candidate = { providerId: "local", title, year: year ?? undefined };
    if (acceptMatch(query, candidate)) return path.join(libraryRoot, name);
    if (
      acceptMatch(
        { title, year: year ?? undefined, kind: "SERIES" },
        { providerId: "local", title: split.title, year: split.year ?? undefined },
      )
    ) {
      return path.join(libraryRoot, name);
    }
  }
  return null;
}

/**
 * About to create a new series folder: name it after what metadata calls
 * the show, so the folder carries the canonical spelling + year and the
 * scanner's later lookup is exact. Callers only reach this for a show they
 * found no row or folder for; the canonical name gets the same row + folder
 * checks again (a stored AKA/originalTitle can bridge a name the request
 * string couldn't), so an existing show is reused, never forked or renamed.
 * Undefined = no canonical name, keep the parse.
 */
export async function adoptCanonicalSeries(
  deps: Pick<AcquireImportDeps, "db" | "canonicalTitle">,
  libraryId: string,
  libraryRoot: string,
  title: string,
  year: number | null,
): Promise<{ title: string; year: number | null; dir: string | null } | undefined> {
  if (!deps.canonicalTitle) return undefined;
  const canon = await deps.canonicalTitle(libraryId, title, year).catch(() => undefined);
  if (!canon || !isSeriesLikeTitle(canon.title)) return undefined;
  const hit = await findExistingSeries(deps, libraryId, canon.title, canon.year).catch(() => undefined);
  const t = hit?.title ?? canon.title;
  const y = hit?.year ?? canon.year ?? year;
  const dir = await resolveSeriesDirOnDisk(libraryRoot, t, y).catch(() => null);
  return { title: t, year: y, dir };
}

/**
 * The provider's side of the contract: an ordinary streamed HTTP response,
 * Content-Length set to the final size, connection stays open until
 * complete, ends normally on success or is destroyed/truncated on failure
 * — there is no trailing error JSON, a short read against Content-Length
 * *is* the failure signal. Both a request-level failure (bad status, no
 * body, no Content-Length) and a short/aborted stream are treated
 * identically: delete whatever was written so far, never leave a
 * truncated file sitting in the library, and never auto-retry.
 */
export async function processAcquireImport(job: Job<AcquireImportJobData>, deps: AcquireImportDeps): Promise<void> {
  const { providerId, downloadId, baseUrl, token, libraryId, query, title, episodeRange } = job.data;
  // Request-level picked title, preserved apart from the per-item `title`
  // above (see AcquireImportJobData.requestTitle) — user intent outranks
  // provider per-item text for series identity.
  const requestTitle = job.data.requestTitle?.trim() || null;
  const library = await deps.db.library.findUnique({ where: { id: libraryId } });
  if (!library) return; // deleted between enqueue and run -- nothing to place this into

  // Series identity is metadata-first: request-level parses (picked title,
  // then query) before the provider per-item title, which can be
  // episode-level junk ("01"). parseAnicliQuery strips release junk
  // internally, so clean inputs parse identically whichever side they come
  // from; the order only matters when they disagree.
  const parsed = parseAnicliQuery(title?.trim() || query);
  const queryParsed = parseAnicliQuery(query);
  const requestParsed = requestTitle ? parseAnicliQuery(requestTitle) : null;
  const ordered = [requestParsed, queryParsed, parsed].filter(
    (p): p is typeof queryParsed => p !== null,
  );
  const stringCands: typeof ordered = [];
  for (const p of ordered) {
    if (stringCands.some((q) => q.title === p.title && q.year === p.year)) continue;
    stringCands.push(p);
  }
  // Best-effort only: a lookup hiccup here degrades to "no match found",
  // not a failed import -- this only ever improves placement, never gates
  // whether the transfer itself can proceed. Series-like-titled hits win
  // over junk-titled ones so a legacy "01" row never shadows the real show
  // when both match different candidates.
  const stringHits: { id: string; title: string; year: number | null }[] = [];
  for (const c of stringCands) {
    const m = await findExistingSeries(deps, libraryId, c.title, c.year).catch(() => undefined);
    if (m && !stringHits.some((h) => h.id === m.id)) stringHits.push(m);
  }
  let existing = stringHits.find((h) => isSeriesLikeTitle(h.title)) ?? stringHits[0];
  // Provider-identity fallback (AniList alias graph) after string misses —
  // or junk-only string hits (legacy fork rows the alias graph can see
  // past). Same machinery scanner resolution trusts. Skipped entirely when
  // no resolver is injected; resolve swallows network faults.
  if ((!existing || !isSeriesLikeTitle(existing.title)) && deps.resolveIdentity) {
    const idb = deps.db as unknown as Partial<SeriesIdentityDeps["db"]>;
    if (idb.externalId && idb.mediaItem) {
      const identityDeps = { db: { externalId: idb.externalId, mediaItem: idb.mediaItem } } as SeriesIdentityDeps;
      const resolved = await Promise.all(
        stringCands.map((c) => deps.resolveIdentity!(c.title, c.year).catch(() => undefined)),
      );
      for (const ids of resolved) {
        if (!ids || ids.length === 0) continue;
        const hit = await findSeriesByExternalIds(identityDeps, libraryId, ids).catch(() => undefined);
        if (hit && !stringHits.some((h) => h.id === hit.id)) stringHits.push(hit);
      }
      existing = stringHits.find((h) => isSeriesLikeTitle(h.title)) ?? stringHits[0];
    }
  }
  // New-folder naming is request-first: the first series-like request-level
  // parse wins; the provider per-item parse is the last resort. Nothing
  // series-like and no existing row means the identity is unresolvable —
  // fail closed (terminal, attempts:1, staging cleaned by the catch below)
  // rather than forking a junk folder ("01", "Episode 5") into the library.
  const named =
    ([requestParsed, queryParsed, parsed].find((p) => p && isSeriesLikeTitle(p.title)) ?? null);
  if (!existing && !named) {
    throw new Error(
      `acquire import (${providerId}/${downloadId}): could not determine series title from provider title/query — refusing to create a junk folder`,
    );
  }
  let effectiveTitle = existing?.title ?? (named as typeof queryParsed).title;
  let effectiveYear = existing?.year ?? named?.year ?? queryParsed.year ?? parsed.year;
  // Season lives only in the folder: prefer the provider's own signal, fall
  // back to the request's ("Season 1 BD 1080p" hid it pre-clean; a provider
  // title with no season at all still lands in the requested season).
  // An explicit season from the admin wins over all of them.
  const effectiveSub =
    job.data.season != null
      ? job.data.season === 0 ? "Specials" : `Season ${job.data.season}`
      : (parsed.sub ?? requestParsed?.sub ?? queryParsed.sub);
  // Reuse the on-disk spelling when the library already has a directory for
  // this show: sanitizeFolder is lossy, so a derived folder need not equal
  // the real one ("Frieren Beyond Journeys End" vs "Frieren Beyond Journey's
  // End") — deriving blindly forks a duplicate show even when matching
  // itself succeeded. Best-effort; falls back to the derived convention.
  let existingDir = await resolveSeriesDirOnDisk(library.rootPath, effectiveTitle, effectiveYear).catch(() => null);
  if (!existing && !existingDir) {
    const canon = await adoptCanonicalSeries(deps, libraryId, library.rootPath, effectiveTitle, effectiveYear);
    if (canon) ({ title: effectiveTitle, year: effectiveYear, dir: existingDir } = canon);
  }
  const finalDir = existingDir
    ? effectiveSub
      ? path.join(existingDir, effectiveSub)
      : existingDir
    : seasonTargetDir(library.rootPath, effectiveTitle, effectiveYear, effectiveSub);
  const stagingDir = acquireImportStagingDir(library.rootPath, providerId, downloadId);
  const tmpPath = path.join(stagingDir, "download.tmp");
  const cleanup = () => rm(stagingDir, { recursive: true, force: true }).catch(() => {});

  try {
    if (!existsSync(library.rootPath)) throw new Error(`library root missing: ${library.rootPath}`);
    await cleanup();
    await mkdir(stagingDir, { recursive: true });

    // This deliberately does not bound the transfer's overall duration --
    // a provider fetching from a slow upstream of its own can legitimately
    // take a long time between bytes without being stuck. What's needed
    // instead is exactly this: reset the clock on every chunk (including
    // the initial connect), only fire if nothing arrives at all for a
    // while. The single outer `finally` is load-bearing -- an exception
    // from fetch() itself (a destroyed connection, not just a bad status)
    // skips right past any clearTimeout that isn't in it, leaving the
    // timer armed and the process alive for no reason.
    const stallMs = deps.stallMs ?? 5 * 60_000;
    const stallMinutes = Math.round(stallMs / 60_000);
    const controller = new AbortController();
    let stallTimer: NodeJS.Timeout;
    const armStall = (msg: string) => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => controller.abort(new Error(msg)), stallMs);
    };

    let res: Response;
    let contentLength: number;
    try {
      armStall(`provider never responded within ${stallMinutes} minutes`);
      res = await fetch(`${baseUrl}/downloads/${downloadId}/stream`, {
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`stream fetch failed: HTTP ${res.status}`);

      contentLength = Number(res.headers.get("content-length"));
      if (!Number.isFinite(contentLength) || contentLength <= 0) {
        throw new Error("provider did not report a Content-Length for the stream");
      }

      armStall(`stream stalled -- no bytes in ${stallMinutes} minutes`);
      await pipeline(
        Readable.fromWeb(res.body as WebReadableStream),
        new StallTracker(() => armStall(`stream stalled -- no bytes in ${stallMinutes} minutes`)),
        createWriteStream(tmpPath),
      );
    } finally {
      clearTimeout(stallTimer!);
    }

    const written = (await stat(tmpPath)).size;
    if (written !== contentLength) {
      throw new Error(`short read: got ${written} of ${contentLength} bytes — treating as a failed transfer`);
    }

    const ext = EXT_BY_CONTENT_TYPE[res.headers.get("content-type") ?? ""] ?? "mkv";
    // Same effective title the folder above was placed under -- keeps a
    // file consistent with its own folder instead of the folder reflecting
    // an existing show's canonical name while the filename still carries
    // this request's raw one.
    //
    // sanitizeFolder truncates its whole input to 80 characters -- reserve
    // room for the episodeRange suffix FIRST (the only thing that actually
    // distinguishes sibling files from one another) instead of truncating
    // the combined string blindly. Confirmed, not theoretical: a title
    // alone at or past 80 characters consumes the entire budget, silently
    // dropping the suffix and leaving every sibling file computing the
    // identical destination path despite genuinely different episodeRange
    // values -- exactly the "only one file landed" failure traced back to
    // a real production run.
    const suffix = episodeRange ? ` - ${episodeRange}` : "";
    const base = effectiveTitle.slice(0, Math.max(1, 80 - suffix.length)) + suffix;
    const filename = acquireFilenameFromContentDisposition(res.headers.get("content-disposition")) ?? `${sanitizeFolder(base)}.${ext}`;

    await mkdir(finalDir, { recursive: true });
    const dest = path.join(finalDir, filename);
    if (existsSync(dest)) {
      // Never clobber existing library content -- the file that matters is
      // already there (most likely a duplicate enqueue for the same id).
      // A real, fully-downloaded transfer ends here every time this
      // fires, so it stays visible rather than a silent no-op -- a
      // provider whose sibling items ever collide on this same path
      // (this is the only thing standing between that and quietly
      // losing a real download) shows up in logs instead of disappearing
      // without a trace.
      console.error(`acquire import (${providerId}/${downloadId}): ${dest} already exists, discarding this transfer as a likely duplicate`);
      await cleanup();
    } else {
      await rename(tmpPath, dest); // same filesystem as staging -- atomic
      await cleanup();
      await deps.enqueueScan(libraryId, "light", deps.scanSettleMs).catch(() => {});
    }
  } catch (err) {
    await cleanup();
    console.error(`acquire import (${providerId}/${downloadId}) failed:`, err);
    throw err; // attempts:1 (queue-side) -- BullMQ marks this terminal, nothing re-drives it
  }
}
