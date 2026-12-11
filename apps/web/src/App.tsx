import { useEffect } from "react";
import { RouterProvider, useRouter, type Route } from "./router";
import { paths } from "./router";
import { SoundProvider } from "./ui/useWiiSound";
import { TopNav } from "./ui/TopNav";
import { Backdrop } from "./ui/Backdrop";
import { HomeView } from "./views/HomeView";
import { LibraryView } from "./views/LibraryView";
import { DetailView } from "./views/DetailView";
import { LoginView } from "./views/LoginView";
import { SetupView } from "./views/SetupView";
import { PrefsView } from "./views/PrefsView";
import { SearchView } from "./views/SearchView";
import { PartyView } from "./views/PartyView";
import { NotFoundView } from "./views/NotFoundView";
import { DownloadsView } from "./views/DownloadsView";
import { WatchPage } from "./WatchPage";
import { AdminView } from "./admin/AdminView";
import { getSetupState } from "./setup-state";
import { useConnectivity, useOnline } from "./useConnectivity";
import { useProfileId } from "./profile";
import { Icon } from "./ui/icons";
import { hideSplashUnlessHeld } from "./splash";
import { InstallPrompt } from "./ui/InstallPrompt";

function Shell() {
  const { route } = useRouter();
  const online = useOnline();
  // Offline, browsing has nothing to show — home, libraries and search open
  // your downloads instead (title pages of downloaded things still work).
  if (!online && (route.view === "home" || route.view === "library" || route.view === "search")) {
    return <ShellRoutes route={{ view: "downloads", seriesId: null }} />;
  }
  return <ShellRoutes route={route} />;
}

function ShellRoutes({ route }: { route: Route }) {
  // Admin is a full-screen console with its own sidebar — no top pill nav.
  if (route.view === "admin") return <AdminView />;
  // Fresh install with no accounts: /login is a dead end (register needs an
  // invite, invites need an admin) — bounce it to the first-run wizard.
  if (route.view === "login") return getSetupState().setupRequired ? <SetupView /> : <LoginView />;
  if (route.view === "setup") return getSetupState().setupRequired ? <SetupView /> : <HomeView />;
  // Fresh install — no accounts yet, so register/invite/login is a dead end
  // (register needs an invite, invites need an admin). Route everywhere to
  // the first-run wizard until the first admin account exists.
  if (getSetupState().setupRequired) return <SetupView />;

  // Anonymous session — don't render views that will just 401 into a blank page.
  if (!localStorage.getItem("hokago_access_token")) return <LoginView />;
  switch (route.view) {
    case "library":
      return <LibraryView libraryId={route.libraryId} />;
    case "detail":
      return <DetailView itemId={route.itemId} />;
    case "player":
      return <WatchPage mediaFileId={route.mediaFileId} />;
    case "prefs":
      return <PrefsView />;
    case "downloads":
      return <DownloadsView seriesId={route.seriesId} />;
    case "search":
      return <SearchView initialQuery={route.q} />;
    case "party":
      return <PartyView code={route.code} />;
    case "notfound":
      return <NotFoundView />;
    default:
      return <HomeView />;
  }
}

function Chrome() {
  const { route } = useRouter();
  const profileId = useProfileId();
  const { online, justReconnected } = useConnectivity(profileId);
  // Runs after the first screen's own effects: views that load their own
  // content (home) have claimed the splash by now; everything else reveals.
  useEffect(hideSplashUnlessHeld, []);
  // Login/setup screens get no nav — Home/search/avatar there just lead back
  // to the same gate. Both exit via a full reload, so this needn't be reactive.
  const signedOut =
    route.view === "login" ||
    getSetupState().setupRequired ||
    !localStorage.getItem("hokago_access_token");
  return (
    <>
      {route.view !== "admin" && route.view !== "player" && <Backdrop />}
      {route.view !== "admin" && !signedOut && <TopNav />}
      {!online && !["downloads", "home", "library", "search", "player", "admin"].includes(route.view) && (
        <OfflineBanner />
      )}
      {justReconnected && route.view !== "admin" && (
        <div className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--hokago-safe-bottom)+1.5rem)] z-50 flex justify-center">
          <div className="pointer-events-auto rounded-full border border-emerald-500/40 bg-emerald-500/90 px-5 py-2.5 text-meta font-bold text-white shadow-panel backdrop-blur">
            back online — watch progress synced
          </div>
        </div>
      )}
      <Shell />
      <InstallPrompt />
    </>
  );
}

function OfflineBanner() {
  const { navigate } = useRouter();
  return (
    <button
      onClick={() => navigate(paths.downloads())}
      className="fixed inset-x-0 top-0 z-40 flex items-center justify-center gap-2 bg-amber-500/90 px-4 pb-2 pt-[calc(var(--hokago-safe-top)+0.5rem)] text-small font-bold text-black shadow-panel backdrop-blur"
    >
      <Icon name="wifi-off" className="h-3.5 w-3.5" />
      You're offline — your downloads still play
    </button>
  );
}

export function App() {
  return (
    <SoundProvider>
      <RouterProvider>
        <Chrome />
      </RouterProvider>
    </SoundProvider>
  );
}