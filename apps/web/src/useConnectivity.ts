import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { clearDetailCache } from "./browse-api";
import { flushWatchSync } from "./offline";
import { setServerReachable } from "./api-client";

// A powered-off server behind a VPN hangs instead of refusing: probes give up after this.
const PROBE_TIMEOUT_MS = 4000;

// App-wide mirror of the state below, for views that only need to read it.
let onlineNow = navigator.onLine !== false;
const onlineListeners = new Set<() => void>();
function publish(next: boolean): void {
  if (next === onlineNow) return;
  onlineNow = next;
  setServerReachable(next);
  for (const l of onlineListeners) l();
}

/** Boot found the server unreachable: start offline (no request waits out a timeout first). */
export function markServerUnreachable(): void {
  publish(false);
}

/** Whether the server is reachable right now (owned by useConnectivity in the app chrome). */
export function useOnline(): boolean {
  return useSyncExternalStore(
    (cb) => {
      onlineListeners.add(cb);
      return () => onlineListeners.delete(cb);
    },
    () => onlineNow,
  );
}

export function isOnline(): boolean {
  return onlineNow;
}

/**
 * Online/offline tracking for the whole app. Two signals:
 *   - navigator.onLine (the link is down)
 *   - /health probe failures (link up but the server unreachable — the
 *     service worker served the app shell, so the page itself loaded fine).
 * While offline, playback writes go to the offline watch-queue; the moment a
 * probe succeeds again, the queue is flushed to /watch-state/sync.
 */
export function useConnectivity(profileId: string | null) {
  const [online, setOnline] = useState(() => onlineNow);
  const [justReconnected, setJustReconnected] = useState(false);
  const onlineRef = useRef(online);
  const profileRef = useRef(profileId);
  profileRef.current = profileId;

  const markOnline = useCallback(() => {
    if (!onlineRef.current) {
      setJustReconnected(true);
      setTimeout(() => setJustReconnected(false), 4000);
    }
    if (!onlineRef.current) clearDetailCache(); // offline snapshots → fresh server data
    onlineRef.current = true;
    setOnline(true);
    publish(true);
    // "online" often fires before the network is usable: retry a few times.
    const flush = (tries: number): void =>
      void flushWatchSync(profileRef.current).catch(() => {
        if (tries > 0) setTimeout(() => flush(tries - 1), 5000);
      });
    flush(3);
  }, []);

  const markOffline = useCallback(() => {
    onlineRef.current = false;
    setOnline(false);
    publish(false);
  }, []);

  // Link-level changes.
  useEffect(() => {
    const goOnline = () => markOnline();
    const goOffline = () => markOffline();
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, [markOnline, markOffline]);

  // Boot probe: an app shell served from the service worker cache boots
  // fine with the server down while navigator.onLine still says true.
  useEffect(() => {
    if (!onlineRef.current) return;
    fetch("/health", { cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
      .then((res) => (res.ok ? markOnline() : markOffline()))
      .catch(() => markOffline());
  }, [markOnline, markOffline]);

  // Server probe: /health is unauthenticated. Poll while offline; the first
  // success is the reconnect moment.
  useEffect(() => {
    if (onlineRef.current) return;
    let cancelled = false;
    const probe = async () => {
      try {
        const res = await fetch("/health", { method: "GET", cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        if (!cancelled && res.ok) markOnline();
      } catch {
        // still offline
      }
    };
    const id = setInterval(() => void probe(), 5000);
    void probe();
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [online, markOnline]);

  return { online, justReconnected };
}
