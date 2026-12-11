/**
 * iOS/iPadOS "Add to Home Screen" advice. Safari evicts a site's storage —
 * OPFS downloads included — after 7 days without a visit; an installed
 * (home-screen) web app is exempt. Advice only: it never gates a download.
 * Shown once with the first download; "Not now" is remembered for good, and
 * the Downloads view can reopen it.
 */
import { useSyncExternalStore } from "react";
import { isIosSafari } from "./download-logic";

const DISMISS_KEY = "hokago_install_prompt_dismissed";

export function isStandalone(): boolean {
  return (
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia?.("(display-mode: standalone)").matches === true
  );
}

/** iOS/iPadOS Safari, not already running from the home screen. */
export function installAdviceApplies(): boolean {
  return isIosSafari(navigator.userAgent, navigator.maxTouchPoints ?? 0) && !isStandalone();
}

let open = false;
const subs = new Set<() => void>();
const set = (v: boolean) => {
  open = v;
  for (const s of subs) s();
};

/** First-download trigger: shows unless dismissed before or not applicable. */
export function maybeShowInstallPrompt(): void {
  if (!installAdviceApplies() || localStorage.getItem(DISMISS_KEY) === "1") return;
  set(true);
}

/** The Downloads view's "how to keep downloads" link — ignores a past dismissal. */
export function openInstallPrompt(): void {
  set(true);
}

export function closeInstallPrompt(remember: boolean): void {
  if (remember) localStorage.setItem(DISMISS_KEY, "1");
  set(false);
}

export function useInstallPromptOpen(): boolean {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    () => open,
  );
}
