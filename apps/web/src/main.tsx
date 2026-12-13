import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@vidstack/react/player/styles/default/theme.css";
import "@vidstack/react/player/styles/default/layouts/video.css";
import "./app.css";
import { App } from "./App";
import { applyFonts, fetchFonts, FONTS_STYLE_TAG_ID } from "./fonts-runtime";
import { fetchSetupState } from "./setup-state";
import { ensureDeviceRegistered } from "./device";
import { resumePendingDownloads } from "./downloads";
import { markServerUnreachable } from "./useConnectivity";

const fontStyle = document.createElement("style");
fontStyle.id = FONTS_STYLE_TAG_ID;
document.head.appendChild(fontStyle);

/** Did the service worker just serve this page from cache because the server didn't answer? */
function swServedFallback(): Promise<boolean> {
  const sw = navigator.serviceWorker?.controller;
  if (!sw) return Promise.resolve(false);
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => resolve(e.data === true);
    sw.postMessage("nav-fell-back", [ch.port2]);
    setTimeout(() => resolve(false), 200); // an old SW that doesn't answer
  });
}

// Nothing renders until these settle, so they give up fast (1.5 s): a server
// powered off behind a VPN hangs rather than refusing. With the link known to
// be down, don't wait at all (fonts still come from the SW's cache).
const linkDown = navigator.onLine === false || (await swServedFallback());
const [fonts, , reachable] = await Promise.all([
  fetchFonts(),
  linkDown ? null : fetchSetupState(),
  linkDown ? false : fetch("/health", { cache: "no-store", signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false),
]);
if (!reachable) markServerUnreachable();
applyFonts(fonts);
// Links a Device row for sessions that predate browsers sending a clientKey;
// downloads need one. Then pick up any download a reload interrupted.
void ensureDeviceRegistered().finally(resumePendingDownloads);

// Offline app shell (dist/sw.js, generated from sw/sw.js by vite.config.ts).
// Production only: in dev it would cache Vite's on-demand module graph.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/sw.js").catch(() => {});
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
