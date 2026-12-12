import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

export type Route =
  | { view: "home" }
  | { view: "library"; libraryId: string }
  | { view: "detail"; itemId: string }
  | { view: "player"; mediaFileId: string; mediaItemId: string; profileId: string; audioStreamIndex: number | null }
  | { view: "party"; code: string | null }
  | { view: "prefs" }
  | { view: "downloads"; seriesId: string | null }
  | { view: "search"; q: string | null }
  | { view: "admin" }
  | { view: "login" }
  | { view: "setup" }
  | { view: "notfound" };

function parse(pathname: string, search: string): Route {
  const parts = pathname.split("/").filter(Boolean);
  const q = new URLSearchParams(search);

  if (parts[0] === "login") return { view: "login" };
  if (parts[0] === "setup") return { view: "setup" };
  if (parts[0] === "admin") return { view: "admin" };
  if (parts[0] === "prefs") return { view: "prefs" };
  // /downloads/show/<id>: one show's downloaded episodes. ("show/" keeps it
  // clear of the API's GET /downloads/:id.)
  if (parts[0] === "downloads") return { view: "downloads", seriesId: parts[1] === "show" && parts[2] ? parts[2] : null };
  // The old offline library and offline player are Downloads + the real player now.
  if (parts[0] === "offline") return { view: "downloads", seriesId: null };
  if (parts[0] === "search") return { view: "search", q: q.get("q") };
  if (parts[0] === "party" && !parts[1]) return { view: "party", code: null };
  if (parts[0] === "party" && parts[1]) return { view: "party", code: parts[1] };
  if (parts[0] === "library" && parts[1]) return { view: "library", libraryId: parts[1] };
  if (parts[0] === "title" && parts[1]) return { view: "detail", itemId: parts[1] };
  if (parts[0] === "watch" && parts[1]) {
    const audio = q.get("audio");
    return {
      view: "player",
      mediaFileId: parts[1],
      mediaItemId: q.get("mediaItemId") ?? "",
      profileId: q.get("profileId") ?? "dev",
      audioStreamIndex: audio !== null ? Number(audio) : null,
    };
  }
  if (parts.length === 0) return { view: "home" };
  return { view: "notfound" };
}

export const paths = {
  home: () => "/",
  login: () => "/login",
  setup: () => "/setup",
  admin: () => "/admin",
  prefs: () => "/prefs",
  downloads: (seriesId?: string | null) => (seriesId ? `/downloads/show/${seriesId}` : "/downloads"),
  search: (query?: string) => (query ? `/search?q=${encodeURIComponent(query)}` : "/search"),
  library: (id: string) => `/library/${id}`,
  detail: (id: string) => `/title/${id}`,
  party: (code?: string | null) => (code ? `/party/${encodeURIComponent(code)}` : "/party"),
  player: (mediaFileId: string, mediaItemId: string, profileId: string, audioStreamIndex?: number | null, partyId?: string | null) =>
    `/watch/${mediaFileId}?mediaItemId=${mediaItemId}&profileId=${profileId}${
      audioStreamIndex != null ? `&audio=${audioStreamIndex}` : ""
    }${partyId ? `&party=${partyId}` : ""}`,
};

type HistState = { idx: number; y: number };
const histState = (): HistState => ({ idx: 0, y: 0, ...(history.state as Partial<HistState> | null) });

/** Pages swap in one synchronous render: no crossfade, no snapshot of the nav scaling between two sizes. */
function transition(update: () => void) {
  flushSync(update);
}

/** Restore a scroll offset once the page is tall enough to hold it (cached views render instantly; fresh ones need a few frames). */
function restoreScroll(y: number) {
  let tries = 0;
  const step = () => {
    const max = document.documentElement.scrollHeight - innerHeight;
    if (max >= y || tries++ > 40) {
      scrollTo(0, Math.min(y, Math.max(0, max)));
      return;
    }
    requestAnimationFrame(step);
  };
  step();
}

const RouterCtx = createContext<{ route: Route; navigate: (path: string) => void; back: () => void } | null>(null);

export function RouterProvider({ children }: { children: ReactNode }) {
  const [route, setRoute] = useState<Route>(() => parse(location.pathname, location.search));

  useEffect(() => {
    history.scrollRestoration = "manual";
    if (history.state == null) history.replaceState({ idx: 0, y: 0 }, "");
    const onPop = () => {
      const { y } = histState();
      transition(() => setRoute(parse(location.pathname, location.search)));
      restoreScroll(y);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const navigate = useCallback((path: string) => {
    const cur = histState();
    // remember where we were, so Back lands on the same row
    history.replaceState({ ...cur, y: scrollY }, "");
    history.pushState({ idx: cur.idx + 1, y: 0 }, "", path);
    transition(() => {
      setRoute(parse(location.pathname, location.search));
      scrollTo(0, 0);
    });
  }, []);

  // Back to wherever you came from inside hokago; Home when the page was opened directly.
  const back = useCallback(() => {
    if (histState().idx > 0) history.back();
    else navigate(paths.home());
  }, [navigate]);

  const value = useMemo(() => ({ route, navigate, back }), [route, navigate, back]);
  return <RouterCtx.Provider value={value}>{children}</RouterCtx.Provider>;
}

export function useRouter() {
  const ctx = useContext(RouterCtx);
  if (!ctx) throw new Error("useRouter must be used within <RouterProvider>");
  return ctx;
}
