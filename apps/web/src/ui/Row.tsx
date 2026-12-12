import { useEffect, useRef, useState } from "react";
import { Tile, type TileItem } from "./Tile";
import { Icon } from "./icons";
import { useWiiSound } from "./useWiiSound";
import { useStaggerEntrance } from "./effects";

export function Row({
  title,
  items,
  onSeeAll,
  onOpen,
  onPrefetch,
  onContextMenu,
}: {
  title: string;
  items: TileItem[];
  onSeeAll?: () => void;
  onOpen: (item: TileItem, artEl: HTMLElement) => void;
  onPrefetch?: (item: TileItem) => void;
  onContextMenu?: (item: TileItem, x: number, y: number) => void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const s = useWiiSound();
  const [ends, setEnds] = useState({ start: true, end: false });
  useStaggerEntrance(scrollerRef, [items]);

  // paddles hide at either end of the rail
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const sync = () =>
      setEnds({ start: el.scrollLeft < 8, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 8 });
    // new items start at the beginning — snapping would otherwise chase the old first card to its new slot
    el.scrollTo({ left: 0, behavior: "instant" });
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    return () => {
      el.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, [items]);

  const scroll = (dir: 1 | -1) => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollBy({ left: (el.clientWidth - 160) * dir });
    s.page(dir);
  };

  if (items.length === 0) return null;

  return (
    <section className="mt-14 max-[820px]:mt-10">
      <div className="mb-4 flex items-baseline gap-3 px-[var(--gutter)]">
        <h3 className="text-[26px] font-extrabold tracking-[-0.025em] text-ink max-[820px]:text-[20px]">{title}</h3>
        {onSeeAll && (
          <button
            className="ml-auto inline-flex items-center gap-0.5 text-[13.5px] font-semibold text-ink-3 transition-colors hover:text-white"
            onClick={onSeeAll}
          >
            See all
            <Icon name="next" className="h-[14px] w-[14px]" />
          </button>
        )}
      </div>
      <div className="group/rail relative">
        <button
          aria-label="Scroll left"
          className="paddle left-2"
          disabled={ends.start}
          onClick={() => scroll(-1)}
        >
          <Icon name="back" className="h-[18px] w-[18px]" />
        </button>
        <div ref={scrollerRef} className="rail-row">
          {items.map((item) => (
            <div
              key={item.id}
              className={
                item.landscape
                  ? "w-[340px] shrink-0 max-[820px]:w-[72vw] max-[820px]:max-w-[300px]"
                  : "w-[200px] shrink-0 max-[820px]:w-[38vw] max-[820px]:max-w-[160px]"
              }
            >
              <Tile item={item} onOpen={onOpen} onPrefetch={onPrefetch} onContextMenu={onContextMenu} />
            </div>
          ))}
        </div>
        <button
          aria-label="Scroll right"
          className="paddle right-2"
          disabled={ends.end}
          onClick={() => scroll(1)}
        >
          <Icon name="next" className="h-[18px] w-[18px]" />
        </button>
      </div>
    </section>
  );
}
