import { useMemo, useRef } from "react";
import { downloadedTitles } from "../browse-api";
import { paths, useRouter } from "../router";
import { Tile, type TileItem } from "../ui/Tile";
import { Icon } from "../ui/icons";
import { cardToTile } from "../ui/tile-mapping";
import { useStaggerEntrance } from "../ui/effects";
import { useLibraryVersion } from "../downloads";

/** Offline, the whole app: one shelf of the downloaded shows and movies, like any library tab. */
export function OfflineShelf() {
  const { navigate } = useRouter();
  const version = useLibraryVersion();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tiles = useMemo(() => downloadedTitles().map(cardToTile), [version]);
  const gridRef = useRef<HTMLDivElement>(null);
  useStaggerEntrance(gridRef, [tiles]);
  const open = (item: TileItem) => navigate(paths.detail(item.id));

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title">
          Downloads
          {tiles.length > 0 && <span className="count">{tiles.length} {tiles.length === 1 ? "title" : "titles"}</span>}
        </h1>
      </div>
      {tiles.length === 0 ? (
        <div className="flex flex-col items-center px-6 py-[76px] pb-24 text-center">
          <Icon name="download" className="h-10 w-10 text-wii opacity-65" />
          <p className="section-title mt-[14px]">Nothing downloaded yet</p>
          <span className="mt-1 text-body text-ink-2">Download episodes or movies while online to watch them here.</span>
        </div>
      ) : (
        <div ref={gridRef} className="poster-grid">
          {tiles.map((t) => (
            <Tile key={t.id} item={t} onOpen={open} />
          ))}
        </div>
      )}
    </div>
  );
}
