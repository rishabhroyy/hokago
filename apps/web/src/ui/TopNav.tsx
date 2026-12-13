import { useEffect, useRef, useState } from "react";
import { fetchLibraries, type LibrarySummary } from "../browse-api";
import { paths, useRouter } from "../router";
import { useIsAdmin, usePrimaryProfile } from "../profile";
import { useSoundToggle, useWiiSound } from "./useWiiSound";
import { clearAuth } from "../api-client";
import { canDownload, forgetDownloads } from "../downloads";
import { offlineEntries } from "../offline";
import { useOnline } from "../useConnectivity";
import { Icon } from "./icons";
import { LogoMark } from "./Logo";
import { starShower, useKonami } from "./effects";

function useClock() {
  const [label, setLabel] = useState(() => formatClock(new Date()));
  useEffect(() => {
    const id = setInterval(() => setLabel(formatClock(new Date())), 10_000);
    return () => clearInterval(id);
  }, []);
  return label;
}

function formatClock(d: Date): { time: string; rest: string } {
  const ap = d.getHours() >= 12 ? "PM" : "AM";
  const h = d.getHours() % 12 || 12;
  const day = d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  return { time: `${h}:${String(d.getMinutes()).padStart(2, "0")}`, rest: `${ap} · ${day}` };
}

export function TopNav() {
  const { route, navigate } = useRouter();
  const s = useWiiSound();
  const { enabled, toggle } = useSoundToggle();
  const clock = useClock();
  // see-through over the art at the top; solid once the page scrolls under it
  const [solid, setSolid] = useState(false);
  useEffect(() => {
    const on = () => setSolid(scrollY > 24);
    on();
    addEventListener("scroll", on, { passive: true });
    return () => removeEventListener("scroll", on);
  }, []);
  const profile = usePrimaryProfile();
  const isAdmin = useIsAdmin();
  const [libraries, setLibraries] = useState<LibrarySummary[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  // Offline the nav is one tab, Downloads (the offline shelf); libraries load on reconnect.
  const online = useOnline();
  useEffect(() => {
    if (online) fetchLibraries().then(setLibraries).catch(() => {});
  }, [online]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  }, []);

  useKonami(() => {
    s.jingle();
    starShower();
  });

  const downloads = canDownload();

  if (route.view === "player" || route.view === "login") return null;

  const go = (path: string, _e?: React.MouseEvent<HTMLElement>) => {
    s.select();
    navigate(path);
  };

  const linkCls = (active: boolean) =>
    `relative flex h-16 items-center px-3.5 text-[15px] font-semibold transition-colors ${
      active
        ? "text-white after:absolute after:inset-x-3.5 after:bottom-0 after:h-[3px] after:rounded-t-full after:bg-wii"
        : "text-ink-2 hover:text-white"
    }`;
  const iconBtn = (active: boolean) =>
    `flex h-10 w-10 items-center justify-center rounded-full transition-colors duration-150 hover:text-white ${
      active ? "text-wii" : "text-ink-2"
    }`;
  const menuItem =
    "flex w-full items-center gap-2.5 px-4 py-2.5 text-left text-meta font-medium text-ink transition-colors hover:bg-white/[.06] hover:text-white";

  return (
    <>
    <nav className={`fixed inset-x-0 top-0 z-[60] flex h-[calc(4rem+var(--hokago-safe-top))] items-center gap-6 transition-[background-color,box-shadow] duration-300 ${solid ? "bg-[#0B0B0C]/95 shadow-[0_1px_0_rgba(255,255,255,.06)] backdrop-blur-xl" : "bg-[linear-gradient(180deg,rgba(0,0,0,.6),transparent)]"} pl-[max(var(--gutter),var(--hokago-safe-left))] pr-[max(var(--gutter),var(--hokago-safe-right))] pt-[var(--hokago-safe-top)] max-[820px]:gap-2`}>
      <button
        className="brand flex items-center gap-2 pr-2 font-display text-[22px] font-bold tracking-[-0.01em] text-white max-[820px]:text-[20px]"
        onClick={(e) => go(paths.home(), e)}
      >
        <LogoMark className="h-[28px] w-[28px]" />
        hokago
      </button>
      {online ? (
        <div className="flex max-[820px]:hidden">
          <button className={linkCls(route.view === "home")} onClick={(e) => go(paths.home(), e)}>
            Home
          </button>
          {libraries.map((lib) => (
            <button
              key={lib.id}
              className={linkCls(route.view === "library" && route.libraryId === lib.id)}
              onClick={(e) => go(paths.library(lib.id), e)}
            >
              {lib.name}
            </button>
          ))}
        </div>
      ) : (
        <div className="flex">
          <button className={linkCls(route.view !== "detail" && route.view !== "prefs")} onClick={(e) => go(paths.downloads(), e)}>
            Downloads
          </button>
        </div>
      )}
      <div className="ml-auto flex items-center gap-1">
        <span className="mr-3 text-[14px] font-semibold tabular-nums text-ink-3 max-[1000px]:hidden">{clock.time} {clock.rest.split(" · ")[0]}</span>
        {/* phones: the library tabs fold into this menu */}
        <div className={`relative hidden ${online ? "max-[820px]:block" : ""}`}>
          <button className={iconBtn(navOpen)} title="Libraries" aria-label="Libraries" onClick={() => setNavOpen((o) => !o)}>
            <Icon name="lib" className="h-[18px] w-[18px]" />
          </button>
          {navOpen && (
            <div className="panel absolute right-0 top-[48px] w-[220px] overflow-hidden rounded-panel py-1.5">
              <button
                className={menuItem}
                onClick={() => {
                  setNavOpen(false);
                  navigate(paths.home());
                }}
              >
                <Icon name="home" className="h-4 w-4" />
                Home
              </button>
              {libraries.map((lib) => (
                <button
                  key={lib.id}
                  className={menuItem}
                  onClick={() => {
                    setNavOpen(false);
                    navigate(paths.library(lib.id));
                  }}
                >
                  <Icon name="lib" className="h-4 w-4" />
                  {lib.name}
                </button>
              ))}
            </div>
          )}
        </div>
        {downloads && online && (
          <button className={iconBtn(route.view === "downloads")} title="Downloads" aria-label="Downloads" onClick={(e) => go(paths.downloads(), e)}>
            <Icon name="download" className="h-[18px] w-[18px]" />
          </button>
        )}
        {online && (
          <>
            <button className={iconBtn(route.view === "party")} title="Watch party" aria-label="Join a watch party" onClick={(e) => go(paths.party(), e)}>
              <Icon name="users" className="h-[18px] w-[18px]" />
            </button>
            <button className={iconBtn(route.view === "search")} title="Search" aria-label="Search" onClick={(e) => go(paths.search(), e)}>
              <Icon name="search" className="h-[18px] w-[18px]" />
            </button>
          </>
        )}
        <div ref={menuRef} className="relative">
          <button
            className="ml-2 flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-wii-deep font-display text-meta font-bold text-white transition-opacity hover:opacity-85"
            title={profile?.name ?? "account"}
            aria-label="Account menu"
            onClick={() => setMenuOpen((o) => !o)}
          >
            {profile?.avatarPath ? (
              <img src={profile.avatarPath} alt="" className="h-full w-full object-cover" />
            ) : (
              (profile?.name?.[0] ?? "h").toUpperCase()
            )}
          </button>
          {menuOpen && (
            <div className="panel absolute right-0 top-[48px] w-[220px] overflow-hidden rounded-panel py-1.5">
              <div className="flex items-center gap-2.5 border-b border-white/[.07] px-4 pb-2.5 pt-2">
                {profile?.avatarPath && <img src={profile.avatarPath} alt="" className="h-6 w-6 rounded-full object-cover" />}
                <div className="min-w-0">
                  <div className="truncate text-meta font-bold text-ink">{profile?.name ?? "…"}</div>
                  <div className="text-small text-ink-3">{isAdmin ? "Admin" : "Member"}</div>
                </div>
              </div>
              {/* the toggles you set once and forget live here, not in the bar */}
              <button onClick={toggle} className={menuItem}>
                <Icon name={enabled ? "vol" : "mute"} className="h-4 w-4" />
                {enabled ? "Sounds on" : "Sounds off"}
              </button>
              <div className="my-1 h-px bg-white/[.07]" />
              <button onClick={() => navigate(paths.prefs())} className={menuItem}>
                <Icon name="gear" className="h-4 w-4" />
                Preferences
              </button>
              {isAdmin && (
                <button onClick={() => navigate(paths.admin())} className={menuItem}>
                  <Icon name="grid" className="h-4 w-4" />
                  Admin panel
                </button>
              )}
              <button
                className="flex w-full items-center gap-2.5 px-4 py-2.5 text-left text-meta font-medium text-ink transition-colors hover:bg-accent/8 hover:text-accent"
                onClick={async () => {
                  if (offlineEntries().length > 0 && !confirm("Signing out removes your downloads from this device.")) return;
                  await forgetDownloads();
                  clearAuth();
                  location.assign("/login");
                }}
              >
                <Icon name="next" className="h-4 w-4" />
                Sign out
              </button>
            </div>
          )}
        </div>
      </div>
    </nav>
    </>
  );
}
