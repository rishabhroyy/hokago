/**
 * Pure hokago → Jellyfin mapping. No I/O: everything a DTO needs is passed
 * in, which is what keeps these functions testable and the layer stateless.
 */
import type {
  CatalogArtwork,
  CatalogItem,
  CatalogMediaSource,
  CatalogStream,
  CatalogUserData,
  LibrarySummary,
} from "./wire.js";
import { imageTag, msToTicks, toJellyfinId } from "./ids.js";
import type { JfBaseItem, JfItemType, JfMediaSource, JfMediaStream, JfUserItemData } from "./types.js";

export type JfImageType = "Primary" | "Backdrop" | "Thumb" | "Banner" | "Logo";

const JF_TYPE: Record<CatalogItem["kind"], JfItemType> = {
  MOVIE: "Movie",
  SERIES: "Series",
  SEASON: "Season",
  EPISODE: "Episode",
};

export const ITEM_KIND: Record<string, CatalogItem["kind"]> = {
  movie: "MOVIE",
  series: "SERIES",
  season: "SEASON",
  episode: "EPISODE",
};

/** Artwork of one kind, best (lowest priority) first. */
function ofKind(art: CatalogArtwork[], kind: CatalogArtwork["kind"]): CatalogArtwork[] {
  return art.filter((a) => a.kind === kind).sort((a, b) => a.priority - b.priority);
}

/**
 * Which hokago artwork answers a Jellyfin image request. Episodes' Primary is
 * their 16:9 still (Jellyfin convention); everything else's is the poster.
 */
export function artworkFor(
  item: Pick<CatalogItem, "kind" | "artwork">,
  type: string,
  index = 0,
): CatalogArtwork | null {
  const t = type.toLowerCase();
  const art = item.artwork;
  let list: CatalogArtwork[] = [];
  if (t === "primary") {
    list = item.kind === "EPISODE" ? [...ofKind(art, "STILL"), ...ofKind(art, "THUMB")] : ofKind(art, "POSTER");
  } else if (t === "backdrop") list = ofKind(art, "BACKDROP");
  else if (t === "thumb") list = [...ofKind(art, "THUMB"), ...(item.kind === "EPISODE" ? ofKind(art, "STILL") : [])];
  else if (t === "banner") list = ofKind(art, "BANNER");
  else if (t === "logo") list = ofKind(art, "LOGO");
  return list[index] ?? null;
}

function tagOf(a: CatalogArtwork | null): string | undefined {
  return a ? imageTag(a.id, a.hash) : undefined;
}

export function userDataDto(
  itemId: string,
  ud: CatalogUserData | null,
  runtimeMs: number | null,
): JfUserItemData {
  const jfId = toJellyfinId(itemId);
  const position = ud && !ud.watched ? ud.positionMs : 0;
  const duration = ud?.durationMs ?? runtimeMs;
  return {
    PlaybackPositionTicks: msToTicks(position) ?? 0,
    PlayCount: ud?.playCount ?? 0,
    IsFavorite: false,
    Played: ud?.watched ?? false,
    ...(ud?.lastWatchedAt ? { LastPlayedDate: new Date(ud.lastWatchedAt).toISOString() } : {}),
    ...(position > 0 && duration ? { PlayedPercentage: Math.min(100, (position / duration) * 100) } : {}),
    ...(ud?.unwatchedCount != null ? { UnplayedItemCount: ud.unwatchedCount } : {}),
    Key: jfId,
    ItemId: jfId,
  };
}

const TEXT_SUBTITLE_CODECS = new Set(["subrip", "srt", "ass", "ssa", "webvtt", "vtt", "mov_text", "text", "tx3g"]);

function streamType(t: CatalogStream["type"]): JfMediaStream["Type"] {
  return t === "VIDEO" ? "Video" : t === "AUDIO" ? "Audio" : t === "SUBTITLE" ? "Subtitle" : t === "ATTACHMENT" ? "Attachment" : "Data";
}

function channelLabel(ch: number | null): string | undefined {
  if (ch == null) return undefined;
  if (ch === 1) return "Mono";
  if (ch === 2) return "Stereo";
  if (ch === 6) return "5.1";
  if (ch === 8) return "7.1";
  return `${ch} ch`;
}

function displayTitle(s: CatalogStream): string {
  const parts: string[] = [];
  if (s.type === "VIDEO") {
    if (s.height) parts.push(`${s.height}p`);
    if (s.codec) parts.push(s.codec.toUpperCase());
    if (s.isHdr) parts.push("HDR");
  } else {
    if (s.title) parts.push(s.title);
    else if (s.lang) parts.push(s.lang);
    if (s.codec) parts.push(s.codec.toUpperCase());
    const ch = s.type === "AUDIO" ? channelLabel(s.channels) : undefined;
    if (ch) parts.push(ch);
    if (s.isForced) parts.push("Forced");
    if (s.isDefault) parts.push("Default");
  }
  return parts.join(" - ") || streamType(s.type);
}

/** Jellyfin codec name for a sidecar subtitle file's format (SRT → "srt", ASS → "ass", …). */
export function sidecarCodec(format: string): string {
  return format.toLowerCase();
}

/** Content-Type for a sidecar served as-is (the API labels every text track as ASS). */
export function sidecarMime(format: string): string {
  switch (format.toUpperCase()) {
    case "SRT": return "application/x-subrip";
    case "VTT": return "text/vtt";
    default: return "text/x-ssa";
  }
}

/** First index used for sidecar subtitles — after every embedded stream (Jellyfin convention). */
export function externalSubtitleIndexBase(source: CatalogMediaSource): number {
  return source.streams.reduce((max, s) => Math.max(max, s.index), -1) + 1;
}

/** The sidecar subtitle track a Jellyfin stream index points at, if any. */
export function externalSubtitleAt(source: CatalogMediaSource, index: number) {
  const externals = source.subtitleTracks.filter((t) => t.external);
  return externals[index - externalSubtitleIndexBase(source)] ?? null;
}

export function mediaStreamsDto(itemId: string, source: CatalogMediaSource, token: string | undefined): JfMediaStream[] {
  const embedded: JfMediaStream[] = source.streams
    .filter((s) => s.type === "VIDEO" || s.type === "AUDIO" || s.type === "SUBTITLE")
    .map((s) => {
      const isTextSub = s.type === "SUBTITLE" && TEXT_SUBTITLE_CODECS.has((s.codec ?? "").toLowerCase());
      return {
        Index: s.index,
        Type: streamType(s.type),
        ...(s.codec ? { Codec: s.codec } : {}),
        ...(s.profile ? { Profile: s.profile } : {}),
        ...(s.lang ? { Language: s.lang } : {}),
        ...(s.title ? { Title: s.title } : {}),
        DisplayTitle: displayTitle(s),
        IsDefault: s.isDefault,
        IsForced: s.isForced,
        IsHearingImpaired: s.isHearingImpaired,
        IsExternal: false,
        ...(s.type === "SUBTITLE"
          ? { IsTextSubtitleStream: isTextSub, SupportsExternalStream: false, DeliveryMethod: "Embed" as const }
          : {}),
        ...(s.width != null ? { Width: s.width } : {}),
        ...(s.height != null ? { Height: s.height } : {}),
        ...(s.bitDepth != null ? { BitDepth: s.bitDepth } : {}),
        ...(s.frameRate != null ? { RealFrameRate: s.frameRate, AverageFrameRate: s.frameRate } : {}),
        ...(s.type === "VIDEO" ? { VideoRange: s.isHdr ? ("HDR" as const) : ("SDR" as const) } : {}),
        ...(s.channels != null ? { Channels: s.channels } : {}),
        ...(s.sampleRate != null ? { SampleRate: s.sampleRate } : {}),
      };
    });

  // Sidecar files: delivered as external text streams. The API streams a
  // sidecar's bytes as-is (only embedded tracks are converted), so advertise
  // the file's real format.
  const base = externalSubtitleIndexBase(source);
  const itemJf = toJellyfinId(itemId);
  const sourceJf = toJellyfinId(source.mediaFileId);
  const tokenQ = token ? `?api_key=${encodeURIComponent(token)}` : "";
  const externals: JfMediaStream[] = source.subtitleTracks
    .filter((t) => t.external)
    .map((t, i) => ({
      Index: base + i,
      Type: "Subtitle" as const,
      Codec: sidecarCodec(t.format),
      ...(t.lang ? { Language: t.lang } : {}),
      ...(t.title ? { Title: t.title } : {}),
      DisplayTitle: [t.title ?? t.lang ?? "Subtitle", t.forced ? "Forced" : null, "External"].filter(Boolean).join(" - "),
      IsDefault: false,
      IsForced: t.forced,
      IsHearingImpaired: t.sdh,
      IsExternal: true,
      IsTextSubtitleStream: !t.requiresBurnIn,
      SupportsExternalStream: !t.requiresBurnIn,
      DeliveryMethod: "External" as const,
      DeliveryUrl: `/Videos/${itemJf}/${sourceJf}/Subtitles/${base + i}/Stream.${sidecarCodec(t.format)}${tokenQ}`,
    }));
  return [...embedded, ...externals];
}

/**
 * Direct play only: Infuse decodes everything itself, so transcoding is
 * never offered and the stream URL is the raw file (Range-capable).
 */
export function mediaSourceDto(item: Pick<CatalogItem, "id" | "title">, source: CatalogMediaSource, token: string | undefined): JfMediaSource {
  const streams = mediaStreamsDto(item.id, source, token);
  const defaultAudio = streams.find((s) => s.Type === "Audio" && s.IsDefault) ?? streams.find((s) => s.Type === "Audio");
  const defaultSub = streams.find((s) => s.Type === "Subtitle" && (s.IsDefault || s.IsForced));
  const sourceJf = toJellyfinId(source.mediaFileId);
  const container = source.container ?? undefined;
  const q = new URLSearchParams({ static: "true", mediaSourceId: sourceJf });
  if (token) q.set("api_key", token);
  return {
    Protocol: "File",
    Id: sourceJf,
    // File name only — never a server path (Infuse must not try to open it directly).
    Path: source.fileName,
    Type: "Default",
    ...(container ? { Container: container } : {}),
    Size: source.sizeBytes,
    Name: source.fileName.replace(/\.[^.]+$/, "") || item.title,
    IsRemote: false,
    ETag: sourceJf,
    ...(source.durationMs != null ? { RunTimeTicks: msToTicks(source.durationMs) } : {}),
    ReadAtNativeFramerate: false,
    IgnoreDts: false,
    IgnoreIndex: false,
    GenPtsInput: false,
    SupportsTranscoding: false,
    SupportsDirectStream: true,
    SupportsDirectPlay: true,
    IsInfiniteStream: false,
    RequiresOpening: false,
    RequiresClosing: false,
    RequiresLooping: false,
    SupportsProbing: true,
    MediaStreams: streams,
    MediaAttachments: [],
    Formats: [],
    ...(source.bitrate != null ? { Bitrate: source.bitrate } : {}),
    ...(defaultAudio ? { DefaultAudioStreamIndex: defaultAudio.Index } : {}),
    ...(defaultSub ? { DefaultSubtitleStreamIndex: defaultSub.Index } : {}),
    DirectStreamUrl: `/Videos/${toJellyfinId(item.id)}/stream${container ? `.${container}` : ""}?${q.toString()}`,
    HasSegments: false,
  };
}

function seasonName(n: number | null): string | undefined {
  if (n == null) return undefined;
  return n === 0 ? "Specials" : `Season ${n}`;
}

export interface ItemDtoOptions {
  serverId: string;
  /** Token appended to stream/subtitle URLs (players fetch them without headers). */
  token?: string;
  /** Series rows of episodes/seasons on the page, for parent image tags. */
  parents?: Map<string, CatalogItem>;
}

export function itemDto(item: CatalogItem, opts: ItemDtoOptions): JfBaseItem {
  const id = toJellyfinId(item.id);
  const type = JF_TYPE[item.kind];
  const isFolder = item.kind === "SERIES" || item.kind === "SEASON";
  const primary = artworkFor(item, "Primary");
  const thumb = artworkFor(item, "Thumb");
  const banner = artworkFor(item, "Banner");
  const logo = artworkFor(item, "Logo");
  const backdrops = item.artwork.filter((a) => a.kind === "BACKDROP").sort((a, b) => a.priority - b.priority);
  const imageTags: Record<string, string> = {};
  if (primary) imageTags.Primary = tagOf(primary)!;
  if (thumb) imageTags.Thumb = tagOf(thumb)!;
  if (banner) imageTags.Banner = tagOf(banner)!;
  if (logo) imageTags.Logo = tagOf(logo)!;

  const series = item.seriesId ? opts.parents?.get(item.seriesId) : undefined;
  const seriesPrimary = series ? artworkFor(series, "Primary") : null;
  const seriesBackdrop = series ? artworkFor(series, "Backdrop") : null;
  const primarySource = item.sources?.[0];

  // Jellyfin parenting: an episode's parent is its season, a season's is
  // its series; top-level items hang off their library view.
  const parentId =
    item.kind === "EPISODE" && item.seasonId
      ? item.seasonId
      : item.kind === "SEASON" && item.seriesId
        ? item.seriesId
        : (item.parentId ?? item.libraryId);

  const dto: JfBaseItem = {
    Id: id,
    ServerId: opts.serverId,
    Name: item.title,
    Type: type,
    IsFolder: isFolder,
    MediaType: isFolder ? "Unknown" : "Video",
    SortName: item.sortTitle,
    ...(item.originalTitle ? { OriginalTitle: item.originalTitle } : {}),
    ...(item.overview ? { Overview: item.overview } : {}),
    ...(item.year != null ? { ProductionYear: item.year } : {}),
    ...(item.premieredAt ? { PremiereDate: new Date(item.premieredAt).toISOString() } : {}),
    ...(item.createdAt ? { DateCreated: new Date(item.createdAt).toISOString() } : {}),
    ...(item.rating != null ? { CommunityRating: Math.round(item.rating * 10) / 10 } : {}),
    Genres: item.genres,
    GenreItems: item.genres.map((g) => ({ Name: g, Id: genreId(g) })),
    Studios: item.studio ? [{ Name: item.studio, Id: genreId(`studio:${item.studio}`) }] : [],
    Tags: [],
    People: [],
    ProviderIds: {},
    ...(item.runtimeMs != null || primarySource?.durationMs != null
      ? { RunTimeTicks: msToTicks(primarySource?.durationMs ?? item.runtimeMs) }
      : {}),
    ParentId: toJellyfinId(parentId),
    ...(item.seriesId ? { SeriesId: toJellyfinId(item.seriesId) } : {}),
    ...(item.seriesTitle ? { SeriesName: item.seriesTitle } : {}),
    ...(item.kind === "EPISODE" && item.seasonId ? { SeasonId: toJellyfinId(item.seasonId) } : {}),
    ...(item.kind === "EPISODE" && seasonName(item.seasonNumber) ? { SeasonName: seasonName(item.seasonNumber) } : {}),
    ...(item.kind === "EPISODE" && item.episodeNumber != null ? { IndexNumber: item.episodeNumber } : {}),
    ...(item.kind === "EPISODE" && item.seasonNumber != null ? { ParentIndexNumber: item.seasonNumber } : {}),
    ...(item.kind === "SEASON" && item.seasonNumber != null ? { IndexNumber: item.seasonNumber } : {}),
    ...(isFolder ? { ChildCount: item.childCount, RecursiveItemCount: item.episodeCount ?? 0 } : {}),
    ...(primarySource?.container ? { Container: primarySource.container } : {}),
    ...(primarySource ? { HasSubtitles: primarySource.subtitleTracks.length > 0 } : {}),
    LocationType: item.kind === "SERIES" && item.episodeCount === 0 ? "Virtual" : "FileSystem",
    ImageTags: imageTags,
    BackdropImageTags: backdrops.map((b) => tagOf(b)!),
    ...(item.seriesId && seriesBackdrop
      ? { ParentBackdropItemId: toJellyfinId(item.seriesId), ParentBackdropImageTags: [tagOf(seriesBackdrop)!] }
      : {}),
    ...(item.seriesId && seriesPrimary
      ? {
          SeriesPrimaryImageTag: tagOf(seriesPrimary)!,
          ...(primary ? {} : { ParentPrimaryImageItemId: toJellyfinId(item.seriesId), ParentPrimaryImageTag: tagOf(seriesPrimary)! }),
        }
      : {}),
    ...(primary?.width && primary.height ? { PrimaryImageAspectRatio: primary.width / primary.height } : {}),
    ...(item.userData ? { UserData: userDataDto(item.id, item.userData, item.runtimeMs) } : {}),
    CanDelete: false,
    CanDownload: !isFolder,
  };
  if (item.sources) {
    dto.MediaSources = item.sources.map((s) => mediaSourceDto(item, s, opts.token));
    dto.MediaStreams = dto.MediaSources[0]?.MediaStreams ?? [];
  }
  return dto;
}

/** Deterministic GUID-shaped id for a name (genres/studios have no hokago row). */
export function genreId(name: string): string {
  // FNV-1a 128-ish: four 32-bit lanes — stable, dependency-free, not security-relevant.
  const lanes = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x7f4a7c15];
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    for (let l = 0; l < 4; l++) lanes[l] = Math.imul(lanes[l]! ^ (c + l), 0x01000193) >>> 0;
  }
  return lanes.map((n) => n.toString(16).padStart(8, "0")).join("");
}

/**
 * Jellyfin libraries are typed; hokago libraries may hold anything (every
 * library lists all kinds by default). Type a view by what it actually
 * holds at the top level — whichever of movies/shows dominates — so Infuse
 * picks the right presentation; ties and empty libraries read as shows.
 */
export function collectionType(counts: { movies: number; series: number }): "movies" | "tvshows" {
  return counts.movies > counts.series ? "movies" : "tvshows";
}

/**
 * Jellyfin VirtualFolderInfo for /Library/VirtualFolders (Infuse fetches it
 * right after UserViews and errors out without it). Locations are
 * placeholders: the layer never knows real server paths, by design.
 */
export function virtualFolderDto(view: JfBaseItem) {
  const location = `/hokago/${view.Name}`;
  return {
    Name: view.Name,
    Locations: [location],
    CollectionType: view.CollectionType,
    ItemId: view.Id,
    PrimaryImageItemId: view.Id,
    RefreshStatus: "Idle",
    LibraryOptions: { PathInfos: [{ Path: location }], EnableRealtimeMonitor: false },
  };
}

export function libraryViewDto(
  lib: LibrarySummary,
  serverId: string,
  counts: { movies: number; series: number },
  primaryTag?: string,
): JfBaseItem {
  const id = toJellyfinId(lib.id);
  return {
    Id: id,
    ServerId: serverId,
    Name: lib.name,
    Type: "CollectionFolder",
    IsFolder: true,
    CollectionType: collectionType(counts),
    SortName: lib.name.toLowerCase(),
    LocationType: "FileSystem",
    ImageTags: primaryTag ? { Primary: primaryTag } : {},
    BackdropImageTags: [],
    CanDelete: false,
    CanDownload: false,
    DisplayPreferencesId: id,
  };
}
