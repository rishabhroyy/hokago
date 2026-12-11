import type { PrismaClient } from "@hokago/db";

/**
 * Every playable file of an item with its probed streams and subtitle
 * tracks, oldest first — the first one is the item's primary file. Shared by
 * /media-items/:id/files (download/version picker) and /catalog/items/:id
 * (media sources for the Jellyfin layer).
 */
export function loadItemFiles(db: PrismaClient, mediaItemId: string) {
  return db.mediaFile.findMany({
    where: { mediaItemId },
    include: { streams: { orderBy: { streamIndex: "asc" } }, subtitleTracks: true },
    orderBy: { createdAt: "asc" },
  });
}

export type ItemFile = Awaited<ReturnType<typeof loadItemFiles>>[number];
