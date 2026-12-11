import { test } from "node:test";
import assert from "node:assert/strict";
import { itemDto, mediaSourceDto, userDataDto, externalSubtitleAt, artworkFor, libraryViewDto, virtualFolderDto } from "./dto.js";
import { userDto, jellyfinUserName } from "./user-dto.js";
import { mapItemsQuery, parseKinds } from "./items-query.js";
import { toJellyfinId } from "./ids.js";
import type { CatalogItem, CatalogMediaSource, LibrarySummary } from "./wire.js";

const SERVER = "a".repeat(32);
const LIB = "11111111-1111-1111-1111-111111111111";
const SERIES = "22222222-2222-2222-2222-222222222222";
const SEASON = "33333333-3333-3333-3333-333333333333";
const EP = "44444444-4444-4444-4444-444444444444";
const FILE = "55555555-5555-5555-5555-555555555555";

function item(over: Partial<CatalogItem> = {}): CatalogItem {
  return {
    id: EP,
    kind: "EPISODE",
    libraryId: LIB,
    parentId: SEASON,
    seriesId: SERIES,
    seriesTitle: "Frieren",
    seasonId: SEASON,
    seasonNumber: 1,
    episodeNumber: 3,
    title: "Killing Magic",
    sortTitle: "frieren 01x03",
    originalTitle: null,
    overview: "An episode.",
    year: 2023,
    rating: 8.94,
    genres: ["Fantasy"],
    studio: "Madhouse",
    runtimeMs: 1_440_000,
    premieredAt: "2023-10-13T00:00:00.000Z",
    createdAt: "2024-01-01T00:00:00.000Z",
    childCount: 0,
    episodeCount: null,
    artwork: [
      { id: "66666666-6666-6666-6666-666666666666", kind: "STILL", hash: "aaaa1111bbbb2222", priority: 1, width: 1920, height: 1080, url: "/artwork/6" },
      { id: "77777777-7777-7777-7777-777777777777", kind: "BACKDROP", hash: "cccc", priority: 2, width: null, height: null, url: "/artwork/7" },
    ],
    mediaFileId: FILE,
    userData: { watched: false, positionMs: 600_000, durationMs: 1_440_000, playCount: 0, lastWatchedAt: null, unwatchedCount: null },
    ...over,
  } as CatalogItem;
}

const source: CatalogMediaSource = {
  mediaFileId: FILE,
  isPrimary: true,
  container: "mkv",
  fileName: "Frieren - 03.mkv",
  sizeBytes: 1_000_000,
  durationMs: 1_440_000,
  bitrate: 5_000_000,
  streams: [
    { index: 0, type: "VIDEO", codec: "hevc", profile: "Main 10", lang: null, title: null, channels: null, sampleRate: null, width: 1920, height: 1080, frameRate: 23.976, bitDepth: 10, isDefault: true, isForced: false, isHearingImpaired: false, isHdr: false },
    { index: 1, type: "AUDIO", codec: "aac", profile: null, lang: "jpn", title: null, channels: 2, sampleRate: 48000, width: null, height: null, frameRate: null, bitDepth: null, isDefault: true, isForced: false, isHearingImpaired: false, isHdr: false },
    { index: 2, type: "SUBTITLE", codec: "ass", profile: null, lang: "eng", title: "Full", channels: null, sampleRate: null, width: null, height: null, frameRate: null, bitDepth: null, isDefault: true, isForced: false, isHearingImpaired: false, isHdr: false },
  ],
  subtitleTracks: [
    { id: "88888888-8888-8888-8888-888888888888", lang: "eng", title: "Full", format: "ASS", forced: false, sdh: false, streamIndex: 2, external: false, requiresBurnIn: false },
    { id: "99999999-9999-9999-9999-999999999999", lang: "spa", title: null, format: "SRT", forced: false, sdh: false, streamIndex: null, external: true, requiresBurnIn: false },
  ],
} as CatalogMediaSource;

test("episode → BaseItemDto", () => {
  const dto = itemDto(item(), { serverId: SERVER, token: "tok" });
  assert.equal(dto.Id, toJellyfinId(EP));
  assert.equal(dto.Type, "Episode");
  assert.equal(dto.IsFolder, false);
  assert.equal(dto.ParentId, toJellyfinId(SEASON));
  assert.equal(dto.SeriesId, toJellyfinId(SERIES));
  assert.equal(dto.SeasonId, toJellyfinId(SEASON));
  assert.equal(dto.IndexNumber, 3);
  assert.equal(dto.ParentIndexNumber, 1);
  assert.equal(dto.SeasonName, "Season 1");
  assert.equal(dto.RunTimeTicks, 1_440_000 * 10_000);
  assert.equal(dto.CommunityRating, 8.9);
  assert.ok(dto.ImageTags.Primary, "episode still is its primary image");
  assert.equal(dto.BackdropImageTags.length, 1);
  assert.equal(dto.UserData?.PlaybackPositionTicks, 600_000 * 10_000);
  assert.equal(dto.UserData?.Played, false);
  assert.equal(dto.CanDelete, false);
  assert.equal(dto.MediaSources, undefined, "sources only when loaded");
});

test("series → folder with unplayed count; parent image tags from the series row", () => {
  const series = item({
    id: SERIES,
    kind: "SERIES",
    parentId: null,
    seriesId: null,
    seriesTitle: null,
    seasonId: null,
    seasonNumber: null,
    episodeNumber: null,
    title: "Frieren",
    childCount: 2,
    episodeCount: 28,
    mediaFileId: null,
    artwork: [{ id: "abababab-abab-abab-abab-abababababab", kind: "POSTER", hash: "pppp", priority: 0, width: 1000, height: 1500, url: "/artwork/p" }],
    userData: { watched: false, positionMs: 0, durationMs: null, playCount: 0, lastWatchedAt: null, unwatchedCount: 25 },
  });
  const dto = itemDto(series, { serverId: SERVER });
  assert.equal(dto.Type, "Series");
  assert.equal(dto.IsFolder, true);
  assert.equal(dto.ParentId, toJellyfinId(LIB), "top-level items hang off their library view");
  assert.equal(dto.RecursiveItemCount, 28);
  assert.equal(dto.UserData?.UnplayedItemCount, 25);
  assert.ok(Math.abs((dto.PrimaryImageAspectRatio ?? 0) - 2 / 3) < 1e-9);

  const ep = itemDto(item({ artwork: [] }), { serverId: SERVER, parents: new Map([[SERIES, series]]) });
  assert.ok(ep.SeriesPrimaryImageTag);
  assert.equal(ep.ParentPrimaryImageItemId, toJellyfinId(SERIES), "no still → fall back to the series poster");
});

test("watched item reports no resume position", () => {
  const ud = userDataDto(EP, { watched: true, positionMs: 1_400_000, durationMs: 1_440_000, playCount: 2, lastWatchedAt: "2024-02-02T00:00:00.000Z", unwatchedCount: null }, 1_440_000);
  assert.equal(ud.Played, true);
  assert.equal(ud.PlaybackPositionTicks, 0);
  assert.equal(ud.PlayCount, 2);
  assert.equal(ud.LastPlayedDate, "2024-02-02T00:00:00.000Z");
});

test("media source is direct-play only with tokenized stream URL", () => {
  const ms = mediaSourceDto(item(), source, "tok en");
  assert.equal(ms.SupportsDirectPlay, true);
  assert.equal(ms.SupportsDirectStream, true);
  assert.equal(ms.SupportsTranscoding, false);
  assert.equal(ms.Id, toJellyfinId(FILE));
  assert.equal(ms.Container, "mkv");
  assert.equal(ms.Path, "Frieren - 03.mkv", "file name only, never the server path");
  assert.ok(ms.DirectStreamUrl?.startsWith(`/Videos/${toJellyfinId(EP)}/stream.mkv?`));
  assert.ok(ms.DirectStreamUrl?.includes("api_key=tok+en"));
  assert.equal(ms.RunTimeTicks, 1_440_000 * 10_000);
  assert.equal(ms.DefaultAudioStreamIndex, 1);

  const video = ms.MediaStreams.find((s) => s.Type === "Video")!;
  assert.equal(video.Codec, "hevc");
  assert.equal(video.BitDepth, 10);
  assert.equal(video.VideoRange, "SDR");
  const embeddedSub = ms.MediaStreams.find((s) => s.Type === "Subtitle" && !s.IsExternal)!;
  assert.equal(embeddedSub.DeliveryMethod, "Embed");
  assert.equal(embeddedSub.IsTextSubtitleStream, true);
  const ext = ms.MediaStreams.find((s) => s.IsExternal)!;
  assert.equal(ext.Index, 3, "sidecars are numbered after every embedded stream");
  assert.equal(ext.DeliveryMethod, "External");
  assert.equal(ext.Codec, "srt", "sidecars are served as-is, so advertise their real format");
  assert.ok(ext.DeliveryUrl?.includes(`/Subtitles/3/Stream.srt`));
  assert.equal(externalSubtitleAt(source, 3)?.id, "99999999-9999-9999-9999-999999999999");
  assert.equal(externalSubtitleAt(source, 2), null);
});

test("image selection", () => {
  const ep = item();
  assert.equal(artworkFor(ep, "Primary")?.kind, "STILL");
  assert.equal(artworkFor(ep, "backdrop")?.kind, "BACKDROP");
  assert.equal(artworkFor(ep, "Backdrop", 1), null);
  assert.equal(artworkFor(ep, "Logo"), null);
});

test("library view + user policy", () => {
  const lib = { id: LIB, name: "Anime", contentProfile: "ANIME", mediaKinds: ["MOVIE", "SERIES", "SEASON", "EPISODE"] } as LibrarySummary;
  const v = libraryViewDto(lib, SERVER, { movies: 3, series: 40 });
  assert.equal(v.Type, "CollectionFolder");
  assert.equal(v.CollectionType, "tvshows");
  assert.equal(libraryViewDto(lib, SERVER, { movies: 12, series: 0 }).CollectionType, "movies");
  const u = userDto({ username: "alice", profileId: SERIES, profileName: "Kids" }, SERVER);
  assert.equal(u.Name, "alice/Kids");
  assert.equal(u.Id, toJellyfinId(SERIES));
  assert.equal(u.Policy.IsAdministrator, false);
  assert.equal(u.Policy.EnableContentDeletion, false);
  assert.equal(u.Policy.EnableContentDownloading, true);
  assert.equal(u.Policy.EnableVideoPlaybackTranscoding, false);
  assert.equal(jellyfinUserName({ username: "alice", profileName: "Alice" }), "alice");
});

test("Items query mapping", () => {
  const libs = new Set([LIB]);
  const m = mapItemsQuery(
    {
      parentId: toJellyfinId(LIB),
      recursive: "true",
      IncludeItemTypes: "Movie,Series",
      SortBy: "DateCreated,SortName",
      SortOrder: "Descending",
      StartIndex: "50",
      Limit: "5000",
      Fields: "Overview,MediaSources",
      Filters: "IsUnplayed",
    },
    libs,
    1000,
  );
  assert.equal(m.empty, false);
  assert.deepEqual(m.query, {
    libraryId: LIB,
    recursive: "true",
    kinds: "MOVIE,SERIES",
    sort: "dateAdded",
    order: "desc",
    offset: 50,
    limit: 1000,
    filter: "unplayed",
    sources: "true",
  });
  const byParent = mapItemsQuery({ ParentId: toJellyfinId(SEASON), SortBy: "ParentIndexNumber,IndexNumber" }, libs, 100);
  assert.equal(byParent.query.parentId, SEASON);
  assert.equal(byParent.query.sort, "episode");
  assert.equal(mapItemsQuery({ IncludeItemTypes: "MusicAlbum" }, libs, 100).empty, true);
  assert.equal(mapItemsQuery({ Filters: "IsFavorite" }, libs, 100).empty, true);
  assert.equal(mapItemsQuery({ Filters: "IsResumable" }, libs, 100).query.filter, "resumable");
  assert.deepEqual(parseKinds(undefined, "Episode,Season").kinds, ["MOVIE", "SERIES"]);
});

test("virtual folders mirror the library views without real paths", () => {
  const view = libraryViewDto({ id: "11111111-1111-1111-1111-111111111111", name: "Movies" } as never, "srv", { movies: 2, series: 0 });
  const vf = virtualFolderDto(view);
  assert.equal(vf.Name, "Movies");
  assert.equal(vf.ItemId, view.Id);
  assert.equal(vf.CollectionType, "movies");
  assert.deepEqual(vf.Locations, ["/hokago/Movies"]);
});
