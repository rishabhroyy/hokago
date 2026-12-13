import { useEffect, useRef, useState } from "react";
import {
  fetchLibraries,
  fetchLibraryItems,
  prefetchMediaItemDetail,
  type LibrarySummary,
  type MediaCard,
} from "../browse-api";
import { paths, useRouter } from "../router";
import { Tile, type TileItem } from "../ui/Tile";
import { Icon } from "../ui/icons";
import { cardToTile } from "../ui/tile-mapping";
import { useWiiSound } from "../ui/useWiiSound";
import { useStaggerEntrance } from "../ui/effects";
import { useOnline } from "../useConnectivity";

// Last shelf seen per library: tab switches and Back render instantly, then refresh.
const libCache = new Map<string, { library: LibrarySummary | null; items: MediaCard[] }>();

export function LibraryView({ libraryId }: { libraryId: string }) {
  const { navigate } = useRouter();
  const s = useWiiSound();
  // Offline the shelf is just what's downloaded (fetchLibraryItems) — no warm online copy.
  const online = useOnline();
  const warm = online ? libCache.get(libraryId) : undefined;
  const [library, setLibrary] = useState<LibrarySummary | null>(warm?.library ?? null);
  const [items, setItems] = useState<MediaCard[]>(warm?.items ?? []);
  const [loaded, setLoaded] = useState(warm != null);
  const gridRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetchLibraries()
      .then((libs) => {
        const lib = libs.find((l) => l.id === libraryId) ?? null;
        setLibrary(lib);
        libCache.set(libraryId, { items: libCache.get(libraryId)?.items ?? [], library: lib });
      })
      .catch(() => {});
    fetchLibraryItems(libraryId)
      .then((list) => {
        // Downloaded titles (files on the box) lead the tab; everything else
        // keeps the server's sortTitle order. Stable sort = each group's
        // internal order is untouched.
        const sorted = list.sort((a, b) => Number(b.isDownloaded) - Number(a.isDownloaded));
        if (online) libCache.set(libraryId, { library: libCache.get(libraryId)?.library ?? null, items: sorted });
        setItems(sorted);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, [libraryId, online]);

  const openDetail = (item: TileItem) => navigate(paths.detail(item.id));
  const prefetch = (item: TileItem) => prefetchMediaItemDetail(item.id);

  useStaggerEntrance(gridRef, [items]);

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title">
          {library?.name ?? "Library"}
          {items.length > 0 && <span className="count">{items.length} {items.length === 1 ? "title" : "titles"}</span>}
        </h1>
      </div>

      {loaded && items.length === 0 ? (
        <div className="flex flex-col items-center px-6 py-[76px] pb-24 text-center">
          <Icon name="sparkle" className="h-10 w-10 text-gold opacity-65" />
          <p className="section-title mt-[14px]">Nothing on this shelf yet</p>
          <span className="mt-1 text-body text-ink-2">
            Scan a folder from the admin panel and it will appear here.
          </span>
        </div>
      ) : (
        <div
          ref={gridRef}
          className="poster-grid"
        >
          {items.map((item) => (
            <Tile key={item.id} item={cardToTile(item)} onOpen={openDetail} onPrefetch={prefetch} />
          ))}
        </div>
      )}
    </div>
  );
}
