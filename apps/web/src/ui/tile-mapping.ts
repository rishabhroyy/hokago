import type { MediaCard } from "../browse-api";
import type { ContinueWatchingEntry } from "@hokago/contract/playback";
import type { TileItem } from "./Tile";

function kindLabel(kind: string): string {
  return kind === "MOVIE" ? "Movie" : kind === "SERIES" ? "Series" : kind === "SEASON" ? "Season" : "Episode";
}

export function cardToTile(item: MediaCard): TileItem {
  return {
    id: item.id,
    title: item.title,
    posterUrl: item.posterUrl,
    subLabel: kindLabel(item.kind),
    badge: item.isDownloaded ? undefined : "Not downloaded",
  };
}

export function continueWatchingToTile(entry: ContinueWatchingEntry): TileItem {
  const item = entry.mediaItem;
  // lead with the show — "Episode 2" alone says nothing; a real episode name rides along in the sub line
  const show = item.kind === "EPISODE" ? entry.seriesTitle : null;
  const generic = /^episode\s*\d+$/i.test(item.title.trim());
  const subLabel =
    item.kind === "EPISODE" && item.seasonNumber != null && item.episodeNumber != null
      ? [`S${item.seasonNumber} E${item.episodeNumber}`, show && !generic ? item.title : null].filter(Boolean).join(" · ")
      : kindLabel(item.kind);
  return {
    id: item.id,
    title: show ?? item.title,
    // Episodes have both posters and backdrops — a continuing episode reads
    // as a landscape "watched so far" card (backdrop), not a vertical poster.
    // Everything in this rail is landscape when it can be (one consistent row
    // shape); a backdrop-less movie falls back to its poster.
    posterUrl: item.backdropUrl ?? item.posterUrl,
    landscape: item.kind === "EPISODE" || item.backdropUrl != null,
    subLabel,
    detailId: entry.detailItemId,
    badge: entry.upNext ? "Up next" : undefined,
    progress: !entry.upNext && entry.durationMs ? entry.positionMs / entry.durationMs : undefined,
  };
}
