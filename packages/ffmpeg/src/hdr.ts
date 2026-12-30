/** HDR as the rest of the pipeline needs it, derived from MediaStream.hdrMeta. */

/** ffprobe/ffmpeg transfer names: PQ (HDR10, Dolby Vision) and HLG. */
export type HdrTransfer = "smpte2084" | "arib-std-b67";

export interface SourceHdr {
  transfer: HdrTransfer;
  /** An HDR-capable player can show the stream as it is. */
  passthrough: boolean;
}

/**
 * hdrMeta is a JSON column, so nothing about it is assumed. Null = SDR.
 *
 * Dolby Vision compatibility 0 (profile 5) has no HDR10/HLG base layer: a
 * player without Dolby Vision shows it green and purple. Rows probed before
 * `dvCompatId` was recorded can't rule that out, so they don't pass through
 * until a rescan probes them again.
 */
export function sourceHdr(hdrMeta: unknown): SourceHdr | null {
  if (typeof hdrMeta !== "object" || hdrMeta === null) return null;
  const { transfer, dvCompatId } = hdrMeta as { transfer?: unknown; dvCompatId?: unknown };
  return {
    // Profile 5 is PQ, but usually isn't tagged as such.
    transfer: transfer === "arib-std-b67" ? "arib-std-b67" : "smpte2084",
    passthrough: dvCompatId !== undefined && dvCompatId !== 0,
  };
}
