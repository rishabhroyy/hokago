import type { PrismaClient } from "@hokago/db";

const filesInclude = { streams: { orderBy: { streamIndex: "asc" as const } }, subtitleTracks: true } as const;

/**
 * Every playable file of an item with its probed streams and subtitle
 * tracks, oldest first — the first one is the item's primary file. Shared by
 * /media-items/:id/files (download/version picker) and /catalog (media
 * sources for the Jellyfin layer).
 */
export function loadItemFiles(db: PrismaClient, mediaItemId: string) {
  return db.mediaFile.findMany({
    where: { mediaItemId },
    include: filesInclude,
    orderBy: { createdAt: "asc" },
  });
}

export type ItemFile = Awaited<ReturnType<typeof loadItemFiles>>[number];

/** loadItemFiles for a page of items in one query, grouped by item (same per-item order). */
export async function loadFilesForItems(db: PrismaClient, mediaItemIds: string[]): Promise<Map<string, ItemFile[]>> {
  const byItem = new Map<string, ItemFile[]>();
  if (mediaItemIds.length === 0) return byItem;
  const files = await db.mediaFile.findMany({
    where: { mediaItemId: { in: mediaItemIds } },
    include: filesInclude,
    orderBy: { createdAt: "asc" },
  });
  for (const f of files) {
    const list = byItem.get(f.mediaItemId);
    if (list) list.push(f);
    else byItem.set(f.mediaItemId, [f]);
  }
  return byItem;
}
