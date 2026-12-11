/**
 * /catalog — paginated, filterable item listing with per-profile user data.
 * The generic read surface behind clients that browse the library as a flat
 * queryable catalog rather than the web app's detail pages (the Jellyfin
 * compatibility layer is the first consumer; the web app can use it too).
 */

import { z } from "zod";
import { MediaKind } from "./browse.js";

export const ArtworkKind = z.enum(["POSTER", "BACKDROP", "STILL", "BANNER", "LOGO", "THUMB"]);
export type ArtworkKind = z.infer<typeof ArtworkKind>;

export const CatalogArtwork = z.object({
  id: z.string(),
  kind: ArtworkKind,
  /** Content hash of the bytes — a stable cache tag. */
  hash: z.string(),
  /** Lower wins within a kind. */
  priority: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  /** Our-origin URL of the bytes (public route). */
  url: z.string(),
});
export type CatalogArtwork = z.infer<typeof CatalogArtwork>;

export const CatalogUserData = z.object({
  /** Leaf items: the PlaybackState mark. SERIES/SEASON: every episode below watched (or an explicit mark). */
  watched: z.boolean(),
  positionMs: z.number(),
  durationMs: z.number().nullable(),
  playCount: z.number(),
  lastWatchedAt: z.coerce.date().nullable(),
  /** SERIES/SEASON only: episodes below not yet watched. Null for leaf items. */
  unwatchedCount: z.number().int().nullable(),
});
export type CatalogUserData = z.infer<typeof CatalogUserData>;

export const CatalogStream = z.object({
  /** Absolute container stream index. */
  index: z.number().int(),
  type: z.enum(["VIDEO", "AUDIO", "SUBTITLE", "ATTACHMENT", "DATA"]),
  codec: z.string().nullable(),
  profile: z.string().nullable(),
  lang: z.string().nullable(),
  title: z.string().nullable(),
  channels: z.number().int().nullable(),
  sampleRate: z.number().int().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  frameRate: z.number().nullable(),
  bitDepth: z.number().int().nullable(),
  isDefault: z.boolean(),
  isForced: z.boolean(),
  isHearingImpaired: z.boolean(),
  isHdr: z.boolean(),
});
export type CatalogStream = z.infer<typeof CatalogStream>;

export const CatalogSubtitleTrack = z.object({
  id: z.string(),
  lang: z.string().nullable(),
  title: z.string().nullable(),
  format: z.string(),
  forced: z.boolean(),
  sdh: z.boolean(),
  /** Embedded tracks: their container stream index. Null for sidecars. */
  streamIndex: z.number().int().nullable(),
  /** A sidecar file next to the media (not inside the container). */
  external: z.boolean(),
  requiresBurnIn: z.boolean(),
});
export type CatalogSubtitleTrack = z.infer<typeof CatalogSubtitleTrack>;

export const CatalogMediaSource = z.object({
  mediaFileId: z.string(),
  isPrimary: z.boolean(),
  /** Normalized container token (mkv, mp4, webm, …). */
  container: z.string().nullable(),
  /** Base file name only — never the server path. */
  fileName: z.string(),
  sizeBytes: z.number(),
  durationMs: z.number().int().nullable(),
  bitrate: z.number().int().nullable(),
  streams: z.array(CatalogStream),
  subtitleTracks: z.array(CatalogSubtitleTrack),
});
export type CatalogMediaSource = z.infer<typeof CatalogMediaSource>;

export const CatalogItem = z.object({
  id: z.string(),
  kind: MediaKind,
  libraryId: z.string(),
  parentId: z.string().nullable(),
  /** Nearest SERIES ancestor (episodes, seasons, show-scoped movies). */
  seriesId: z.string().nullable(),
  seriesTitle: z.string().nullable(),
  /** Parent SEASON of an episode. */
  seasonId: z.string().nullable(),
  seasonNumber: z.number().int().nullable(),
  episodeNumber: z.number().int().nullable(),
  /** Display title (an episode's provider title when known). */
  title: z.string(),
  sortTitle: z.string(),
  originalTitle: z.string().nullable(),
  overview: z.string().nullable(),
  year: z.number().int().nullable(),
  /** 0–10. */
  rating: z.number().nullable(),
  genres: z.array(z.string()),
  studio: z.string().nullable(),
  runtimeMs: z.number().int().nullable(),
  premieredAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
  /** Direct children (seasons of a series, episodes of a season). */
  childCount: z.number().int(),
  /** SERIES/SEASON: episodes anywhere below. Null for leaf items. */
  episodeCount: z.number().int().nullable(),
  artwork: z.array(CatalogArtwork),
  /** Primary playable file (leaf items). */
  mediaFileId: z.string().nullable(),
  /** Null unless a profileId was passed. */
  userData: CatalogUserData.nullable(),
  /** Media sources of a leaf item — only present when requested (`sources=true`) or on the detail route. */
  sources: z.array(CatalogMediaSource).optional(),
});
export type CatalogItem = z.infer<typeof CatalogItem>;

const csv = z
  .string()
  .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean));
const bool = z.enum(["true", "false"]).transform((v) => v === "true");

export const CatalogSort = z.enum(["name", "dateAdded", "premiered", "year", "rating", "runtime", "episode"]);
export type CatalogSort = z.infer<typeof CatalogSort>;

/** `sources=true` attaches each leaf item's media sources (one bulk query). */
const sources = bool.optional();

export const CatalogItemsQuery = z.object({
  sources,
  profileId: z.string().optional(),
  libraryId: z.string().optional(),
  parentId: z.string().optional(),
  /** false (default): direct children of parentId/libraryId (top level when neither). true: every descendant. */
  recursive: bool.optional(),
  /** Comma-separated MediaKind list. */
  kinds: csv.optional(),
  /** Comma-separated item ids. */
  ids: csv.optional(),
  search: z.string().max(200).optional(),
  genre: z.string().max(200).optional(),
  /** Requires profileId; ignored without one. */
  filter: z.enum(["resumable", "played", "unplayed"]).optional(),
  sort: CatalogSort.default("name"),
  order: z.enum(["asc", "desc"]).default("asc"),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type CatalogItemsQuery = z.input<typeof CatalogItemsQuery>;

export const CatalogItemsResponse = z.object({
  items: z.array(CatalogItem),
  /** Total matching items across all pages. */
  total: z.number().int(),
});
export type CatalogItemsResponse = z.infer<typeof CatalogItemsResponse>;


export const CatalogItemDetail = CatalogItem.extend({
  /** Always present on the detail route (empty for SERIES/SEASON). */
  sources: z.array(CatalogMediaSource),
});
export type CatalogItemDetail = z.infer<typeof CatalogItemDetail>;

export const CatalogItemParams = z.object({ id: z.string() });
export const CatalogItemQuery = z.object({ profileId: z.string().optional() });

/** Recently added, newest first; episodes collapse into their series. */
export const CatalogLatestQuery = z.object({
  sources,
  profileId: z.string().optional(),
  libraryId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type CatalogLatestQuery = z.input<typeof CatalogLatestQuery>;

/** In-progress items (one per series), most recently watched first. */
export const CatalogResumeQuery = z.object({
  sources,
  profileId: z.string(),
  kinds: csv.optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type CatalogResumeQuery = z.input<typeof CatalogResumeQuery>;

/** Next episode to watch per series (in-progress one, or the one after the last finished). */
export const CatalogNextUpQuery = z.object({
  sources,
  profileId: z.string(),
  seriesId: z.string().optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type CatalogNextUpQuery = z.input<typeof CatalogNextUpQuery>;

export const NotFoundError = z.object({ error: z.string() });
