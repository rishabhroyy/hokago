/**
 * hokago ids are dashed UUIDs; Jellyfin clients speak 32-hex dashless GUIDs.
 * The mapping is a pure reformat — no lookup table, nothing to lose.
 */

const HEX32 = /^[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** hokago UUID → Jellyfin id. */
export function toJellyfinId(uuid: string): string {
  return uuid.replace(/-/g, "").toLowerCase();
}

/** Jellyfin id (dashless or dashed, any case) → hokago UUID; null if it isn't one. */
export function toUuid(id: string | undefined | null): string | null {
  if (!id) return null;
  const s = id.trim().toLowerCase();
  if (UUID.test(s)) return s;
  if (!HEX32.test(s)) return null;
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/** Jellyfin time unit: 100ns ticks. */
export const TICKS_PER_MS = 10_000;

export function msToTicks(ms: number | null | undefined): number | undefined {
  return ms == null ? undefined : Math.round(ms * TICKS_PER_MS);
}

export function ticksToMs(ticks: number | null | undefined): number {
  if (ticks == null || !Number.isFinite(ticks) || ticks < 0) return 0;
  return Math.round(ticks / TICKS_PER_MS);
}

/**
 * Image tag: identifies an artwork row *and* its current bytes. The first 32
 * hex are the artwork id (so an image request carrying `tag=` resolves with
 * no token and no lookup); the suffix is the content hash prefix, so the tag
 * changes exactly when the bytes do and client caches stay correct.
 */
export function imageTag(artworkId: string, hash: string): string {
  return `${toJellyfinId(artworkId)}${hash.replace(/[^0-9a-z]/gi, "").slice(0, 12).toLowerCase()}`;
}

/** Artwork UUID out of an image tag, or null. */
export function artworkIdFromTag(tag: string | undefined | null): string | null {
  if (!tag || tag.length < 32) return null;
  return toUuid(tag.slice(0, 32));
}
