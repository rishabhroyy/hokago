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

// All three give up after 3 s: a server powered off behind a VPN hangs rather
// than refusing, and nothing renders until these settle.
const [fonts, , reachable] = await Promise.all([
  fetchFonts(),
  fetchSetupState(),
  fetch("/health", { cache: "no-store", signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false),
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
