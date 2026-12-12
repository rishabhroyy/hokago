import { useRef, useState } from "react";
import { Icon, type IconName } from "./icons";
import { useWiiSound } from "./useWiiSound";
import { useDownloadedIds } from "../downloads";
import { useOnline } from "../useConnectivity";

export const HUE_CLASS: Record<number, string> = {
  1: "bg-gradient-to-br from-p1a to-p1b",
  2: "bg-gradient-to-br from-p2a to-p2b",
  3: "bg-gradient-to-br from-p3a to-p3b",
  4: "bg-gradient-to-br from-p4a to-p4b",
  5: "bg-gradient-to-br from-p5a to-p5b",
  6: "bg-gradient-to-br from-p6a to-p6b",
};

// No genre/icon field exists on MediaItem — hue and icon are derived
// deterministically from the id so the same title always looks the same.
const ICON_POOL: IconName[] = ["window", "teacup", "music", "cherry", "cloudsun", "paperplane", "lantern", "cassette"];

function hashId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function hueFor(id: string): number {
  return (hashId(id) % 6) + 1;
}

export function iconFor(id: string): IconName {
  return ICON_POOL[hashId(id) % ICON_POOL.length];
}

export interface TileItem {
  id: string;
  title: string;
  /** Art URL — poster for most rows, backdrop for landscape episode tiles. */
  posterUrl: string | null;
  /** Landscape (episode backdrop) art — rows render these wider with a 16:9 crop. */
  landscape?: boolean;
  subLabel: string;
  badge?: string;
  progress?: number;
  /** Detail page to land on when opened — series for an episode, else the item itself. */
  detailId?: string;
}

export function Tile({
  item,
  onOpen,
  onPrefetch,
  onContextMenu,
}: {
  item: TileItem;
  onOpen: (item: TileItem, artEl: HTMLElement) => void;
  onPrefetch?: (item: TileItem) => void;
  onContextMenu?: (item: TileItem, x: number, y: number) => void;
}) {
  const artRef = useRef<HTMLDivElement>(null);
  const s = useWiiSound();
  // A movie, an episode, or a show with something saved on this device.
  const ids = useDownloadedIds();
  const downloaded = ids.has(item.id);
  // Offline, only what can open greys in — like a music app's offline library.
  const unavailable = !useOnline() && !downloaded && !(item.detailId && ids.has(item.detailId));
  const card = !!item.landscape;
  const upNext = item.badge === "Up next";
  // nothing on the server yet: quieter art instead of a pill on every poster
  const notHere = item.badge === "Not downloaded";
  // what the image turned out to be: tiny placeholders count as missing, and a
  // landscape frame in a poster slot is shown whole over a blur of itself
  const [shape, setShape] = useState<"ok" | "bad" | "wide">("ok");
  const onArt = (img: HTMLImageElement) => {
    img.classList.add("ok");
    const { naturalWidth: w, naturalHeight: h } = img;
    if (w < 120) setShape("bad");
    else if (!card && w / h > 1.05) setShape("wide");
  };
  const posterUrl = shape === "bad" ? null : item.posterUrl;

  return (
    <button
      className={`group block w-full text-left ${unavailable ? "pointer-events-none cursor-default opacity-35 grayscale" : "cursor-pointer"}`}
      disabled={unavailable}
      aria-label={unavailable ? `${item.title}, not downloaded` : item.title}
      title={notHere ? "Not on this server yet" : undefined}
      onPointerEnter={() => {
        s.hover();
        onPrefetch?.(item);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenu?.(item, e.clientX, e.clientY);
      }}
      onClick={() => {
        s.select();
        if (artRef.current) onOpen(item, artRef.current);
      }}
    >
      <div
        ref={artRef}
        className={`tile-art relative flex ${card ? "aspect-video" : "aspect-[2/3]"} items-center justify-center overflow-hidden rounded-[10px] ${
          posterUrl ? "bg-paper-2" : HUE_CLASS[hueFor(item.id)]
        } ${notHere ? "opacity-55 saturate-[.6]" : ""}`}
      >
        {posterUrl ? (
          <>
            {shape === "wide" && (
              <img src={posterUrl} alt="" className="absolute inset-0 h-full w-full scale-125 object-cover blur-xl brightness-[.6]" />
            )}
            <img
              src={posterUrl}
              alt=""
              loading="lazy"
              className={`fade-img absolute inset-x-0 top-0 w-full ${
                shape === "wide"
                  ? "bottom-0 m-auto h-auto max-h-full object-contain"
                  : card
                    ? "h-[124%] object-cover object-top" // frame grabs: burned-in subtitles fall off the bottom
                    : "h-full object-cover"
              }`}
              onLoad={(e) => onArt(e.currentTarget)}
              onError={() => setShape("bad")}
              ref={(el) => {
                // already decoded (cached): show it now, no fade — revisiting a page shouldn't blink every poster
                if (el?.complete && el.naturalWidth && !el.classList.contains("ok")) {
                  el.style.transition = "none";
                  onArt(el);
                }
              }}
            />
          </>
        ) : (
          <Icon name={iconFor(item.id)} className="relative h-[34%] w-[34%] text-white/90" />
        )}
        {downloaded && (
          <span
            className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full bg-wii-deep text-white"
            title="Downloaded"
            aria-label="Downloaded"
          >
            <Icon name="download" className="h-3.5 w-3.5" />
          </span>
        )}
        {item.badge && !upNext && !notHere && (
          <span className="absolute left-2 top-2 rounded-[4px] bg-black/70 px-2 py-[3px] text-[11px] font-bold text-white">{item.badge}</span>
        )}
        {item.progress != null && (
          <span className="absolute inset-x-0 bottom-0 h-1 bg-white/20">
            <b className="block h-full bg-wii" style={{ width: `${Math.round(item.progress * 100)}%` }} />
          </span>
        )}
      </div>
      <div className="mt-2.5 truncate text-[15px] font-semibold text-ink transition-colors group-hover:text-wii max-[820px]:text-[14px]" title={item.title}>
        {item.title}
      </div>
      <div className="mt-0.5 truncate text-[13px] font-medium tabular-nums text-ink-3">
        {upNext ? <span className="font-semibold text-wii">Up next · </span> : null}
        {item.subLabel}
      </div>
    </button>
  );
}
