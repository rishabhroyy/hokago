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

const fontStyle = document.createElement("style");
fontStyle.id = FONTS_STYLE_TAG_ID;
document.head.appendChild(fontStyle);

applyFonts(await fetchFonts());
await fetchSetupState();
// Links a Device row for sessions that predate browsers sending a clientKey;
// downloads need one. Then pick up any download a reload interrupted.
void ensureDeviceRegistered().finally(resumePendingDownloads);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
