import { useEffect, useRef, useState } from "react";
import type { HomeSlide } from "@hokago/contract/home";
import { Icon } from "./icons";
import { useWiiSound } from "./useWiiSound";
import { HUE_CLASS, hueFor } from "./Tile";
import { fetchMediaItemDetail } from "../browse-api";
import { useProfileId } from "../profile";

const HERO_MS = 8000;


/**
 * How a slide's art can be shown, decided from the pixels we actually got:
 * - "wide": a landscape image big enough to fill the billboard edge to edge
 * - "card": a poster, or a landscape image too small to blow up — shown whole
 *   on the right over a dim blur of itself
 * - "none": missing or broken (a 64px placeholder) — the title's pastel
 */
type Fit = "wide" | "card" | "none";
const fitCache = new Map<string, Fit>();
function measure(url: string): Promise<Fit> {
  const hit = fitCache.get(url);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const { naturalWidth: w, naturalHeight: h } = img;
      // ultra-wide banners (AniList's are ~5:1) can't fill a 16:9 screen without a blurry crop
      const fit: Fit = w < 200 ? "none" : w / h >= 1.3 && w / h <= 2.4 && w >= 1200 ? "wide" : "card";
      fitCache.set(url, fit);
      resolve(fit);
    };
    img.onerror = () => resolve("none");
    img.src = url;
  });
}
type Pick = { url: string | null; fit: Fit };
// remembered per slide so coming back to Home paints the art on the first frame, not a beat later
const pickCache = new Map<string, Pick>();
const slideKey = (sl: HomeSlide) => `${sl.kind}:${sl.mediaItemId ?? sl.detailId}:${sl.backdropUrl}:${sl.posterUrl}`;

/** What a slide shows: its show's wide art edge to edge, else the poster whole. Cached per slide. */
const pending = new Map<string, Promise<Pick>>();
export function pickArt(sl: HomeSlide, profileId: string | null | undefined): Promise<Pick> {
  const key = slideKey(sl);
  const hit = pickCache.get(key);
  if (hit) return Promise.resolve(hit);
  if (!pending.has(key)) {
    pending.set(
      key,
      (async () => {
        // a continuing EPISODE's art is that episode's: borrow the show's (detail is cached, and "More info" wants it anyway)
        const episodeFrame = sl.kind === "CONTINUE" && sl.mediaItemId != null && sl.mediaItemId !== sl.detailId;
        const show = episodeFrame && sl.detailId ? await fetchMediaItemDetail(sl.detailId, profileId).catch(() => null) : null;
        const backdropUrl = episodeFrame ? (show?.backdropUrl ?? null) : sl.backdropUrl;
        const posterUrl = (episodeFrame ? show?.posterUrl : null) ?? sl.posterUrl;
        const b = backdropUrl ? await measure(backdropUrl) : "none";
        const p = b !== "wide" && posterUrl ? await measure(posterUrl) : "none";
        const pick: Pick =
          b === "wide" ? { url: backdropUrl, fit: "wide" }
          : p !== "none" ? { url: posterUrl, fit: "card" }
          : b === "card" ? { url: backdropUrl, fit: "card" }
          : { url: null, fit: "none" };
        pickCache.set(key, pick);
        pending.delete(key);
        return pick;
      })(),
    );
  }
  return pending.get(key)!;
}

function useFits(slides: HomeSlide[], profileId: string | null | undefined) {
  const cached = () => Object.fromEntries(slides.flatMap((sl, i) => (pickCache.has(slideKey(sl)) ? [[i, pickCache.get(slideKey(sl))!]] : [])));
  const [fits, setFits] = useState<Record<number, Pick>>(cached);
  const sig = slides.map(slideKey).join("|");
  useEffect(() => {
    let alive = true;
    setFits(cached());
    slides.forEach((sl, i) => {
      if (pickCache.has(slideKey(sl))) return;
      void pickArt(sl, profileId).then((pick) => alive && setFits((f) => ({ ...f, [i]: pick })));
    });
    return () => {
      alive = false;
    };
    // keyed on the slides' identity, not the array (Home rebuilds it every render)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, profileId]);
  return fits;
}

/**
 * The billboard: the featured title's art edge to edge under a see-through nav,
 * melting into the page. Slides crossfade on a timer (paused on hover/focus),
 * with arrows, page dashes and swipe on phones.
 */
export function Hero({
  slides,
  onPlay,
  onDetail,
  onPrefetch,
}: {
  slides: HomeSlide[];
  onPlay: (slide: HomeSlide) => void;
  onDetail: (slide: HomeSlide) => void;
  onPrefetch?: (slide: HomeSlide) => void;
}) {
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);
  const s = useWiiSound();
  const touchX = useRef<number | null>(null);
  // the copy only animates when the slide changes — arriving on Home shows it settled, not fading in
  const moved = useRef(false);
  const count = slides.length;
  const index = active % Math.max(count, 1);
  const fits = useFits(slides, useProfileId());

  // auto-advance; any manual pick restarts the countdown (active is a dep)
  useEffect(() => {
    if (count <= 1 || paused) return;
    const id = setTimeout(() => {
      if (!document.hidden) {
        moved.current = true;
        setActive((a) => (a + 1) % count);
      }
    }, HERO_MS);
    return () => clearTimeout(id);
  }, [count, paused, active]);

  if (count === 0) return null;
  const slide = slides[index];

  const pick = (i: number) => {
    s.select();
    moved.current = true;
    setActive(i);
  };
  const go = (dir: 1 | -1) => {
    s.page(dir);
    moved.current = true;
    setActive((a) => (a + dir + count) % count);
  };

  const meta = [slide.year, slide.sub].filter((x) => x != null && x !== "");
  const hasActions = slide.mediaFileId != null || slide.detailId != null;

  return (
    // the billboard: art edge to edge, melting into the page — no frame, no ornament
    <section
      className="group/hero relative h-[clamp(560px,86vh,860px)] overflow-hidden max-[820px]:h-[min(82svh,700px)]"
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
      onTouchStart={(e) => {
        touchX.current = e.touches[0].clientX;
      }}
      onTouchEnd={(e) => {
        if (touchX.current == null || count <= 1) return;
        const dx = e.changedTouches[0].clientX - touchX.current;
        touchX.current = null;
        if (Math.abs(dx) > 50) go(dx < 0 ? 1 : -1);
      }}
    >
      {slides.map((sld, i) => {
        const f = fits[i];
        return (
          <div
            key={i}
            aria-hidden={i !== index}
            className={`hero-slide absolute inset-0 ${f?.fit === "none" ? HUE_CLASS[hueFor(sld.title)] : ""} ${i === index && f ? "on opacity-100" : "pointer-events-none opacity-0"}`}
          >
            {f?.fit === "wide" && f.url && (
              // grows past the bottom edge: burned-in subtitles on frame grabs live in the lowest ~15%
              <img src={f.url} alt="" className="hero-art absolute inset-x-0 top-0 h-[116%] w-full object-cover object-top" />
            )}
            {f?.fit === "card" && f.url && (
              // the same art, dimmed and soft, fills the whole width so the left isn't a black void
              <img src={f.url} alt="" className="absolute inset-0 h-full w-full scale-110 object-cover object-[50%_25%] blur-2xl brightness-[.42] saturate-[1.1]" />
            )}
            {f?.fit === "card" && f.url && (
              <img
                src={f.url}
                alt=""
                className="hero-poster hero-art absolute right-[4%] top-0 h-[112%] w-auto max-w-[60%] object-contain object-top max-[820px]:inset-x-0 max-[820px]:h-[80%] max-[820px]:w-full max-[820px]:max-w-none max-[820px]:object-cover max-[820px]:object-[50%_12%]"
              />
            )}
          </div>
        );
      })}
      {/* legibility: dark on the left under the copy, and the bottom melts into the page */}
      <div className="pointer-events-none absolute inset-0 bg-[linear-gradient(90deg,rgba(11,11,12,.92)_0%,rgba(11,11,12,.6)_30%,rgba(11,11,12,0)_58%)] max-[820px]:bg-none" />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[45%] bg-[linear-gradient(0deg,#0B0B0C_0%,rgba(11,11,12,.7)_40%,transparent)] max-[820px]:h-[70%]" />

      <div
        key={index}
        className={`${moved.current ? "hero-copy" : ""} absolute bottom-[14%] left-[var(--gutter)] right-[var(--gutter)] max-w-[600px] text-white max-[820px]:bottom-10`}
      >
        <div className="flex items-center gap-2 font-display text-[15px] font-bold text-wii-2">
          <span className="h-1.5 w-1.5 rounded-full bg-wii shadow-[0_0_10px_2px_rgba(92,198,238,.6)]" />
          {slide.label}
        </div>
        <h1
          className={`mb-3 mt-2.5 line-clamp-3 pb-[.08em] font-display font-bold leading-[1.1] tracking-[-0.025em] [text-wrap:balance] ${
            slide.title.length > 24
              ? "text-[clamp(36px,3.4vw,48px)] max-[820px]:text-[clamp(28px,8vw,34px)]"
              : "text-[clamp(48px,4.6vw,64px)] max-[820px]:text-[clamp(32px,9.5vw,42px)]"
          }`}
        >
          {slide.title}
        </h1>
        {meta.length > 0 ? (
          <div className="text-[15px] font-medium text-white/70 max-[820px]:text-[13.5px]">{meta.join("  ·  ")}</div>
        ) : (
          <div />
        )}
        {slide.progress != null ? (
          <div className="mt-4 flex items-center gap-3 text-[13.5px] font-medium tabular-nums text-white/70">
            <span className="h-1 w-[200px] overflow-hidden rounded-full bg-white/20 max-[820px]:w-[120px]">
              <b className="block h-full bg-wii" style={{ width: `${Math.round(slide.progress * 100)}%` }} />
            </span>
            {slide.timeLeftLabel}
          </div>
        ) : (
          <div />
        )}
        {hasActions && (
          <div className="mt-7 flex gap-3 max-[820px]:mt-5">
            {slide.mediaFileId != null && (
              <button className="btn-primary max-[820px]:flex-1" onClick={() => onPlay(slide)}>
                <Icon name="play" />
                {slide.progress != null ? "Resume" : "Play"}
              </button>
            )}
            {slide.detailId != null && (
              <button className="btn-ghost max-[820px]:flex-1" onPointerEnter={() => onPrefetch?.(slide)} onClick={() => onDetail(slide)}>
                <Icon name="info" />
                More info
              </button>
            )}
          </div>
        )}
        {count > 1 && (
          <div className="mt-8 flex gap-2 max-[820px]:mt-6">
            {slides.map((sld, i) => (
              <button
                key={i}
                aria-label={`Show ${sld.title}`}
                onClick={() => pick(i)}
                onPointerEnter={() => onPrefetch?.(sld)}
                className="h-1 w-7 overflow-hidden rounded-full bg-white/25 transition-colors hover:bg-white/45"
              >
                {i === index && (
                  <b
                    key={`${i}-${paused}`}
                    className="hero-fill block h-full rounded-full bg-wii"
                    style={{ ["--dur" as string]: `${HERO_MS}ms`, animationPlayState: paused ? "paused" : "running" }}
                  />
                )}
              </button>
            ))}
          </div>
        )}
      </div>

      {count > 1 && (
        <>
          <button
            aria-label="Previous"
            onClick={() => go(-1)}
            className="absolute left-3 top-1/2 hidden -translate-y-1/2 p-2 text-white/70 opacity-0 transition-opacity hover:text-white group-hover/hero:opacity-100 min-[821px]:block pointer-coarse:hidden"
          >
            <Icon name="back" className="h-7 w-7" />
          </button>
          <button
            aria-label="Next"
            onClick={() => go(1)}
            className="absolute right-3 top-1/2 hidden -translate-y-1/2 p-2 text-white/70 opacity-0 transition-opacity hover:text-white group-hover/hero:opacity-100 min-[821px]:block pointer-coarse:hidden"
          >
            <Icon name="next" className="h-7 w-7" />
          </button>
        </>
      )}
    </section>
  );
}
