/**
 * This browser's identity as a server-side `Device` row. Downloads are owned
 * by a device (POST /downloads takes deviceId), so a browser that wants to
 * download needs one: a stable per-browser clientKey (a UUID kept in
 * localStorage — the same storage OPFS downloads live and die with) linked
 * to the account via /auth/login or /auth/device with platform WEB.
 */
import { api, ensureAccessToken, getDeviceId, storeDeviceId } from "./api-client";
import { deviceNameFromUA } from "./download-logic";

export { getDeviceId };

const CLIENT_KEY = "hokago_client_key";

export function clientKey(): string {
  let key = localStorage.getItem(CLIENT_KEY);
  if (!key) {
    // randomUUID is secure-context only; plain-http LAN installs still get a key.
    key =
      typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(CLIENT_KEY, key);
  }
  return key;
}

export function deviceName(): string {
  return deviceNameFromUA(navigator.userAgent, navigator.maxTouchPoints ?? 0);
}

/** What /auth/login sends so the session binds to this browser's Device row. */
export function deviceLoginFields(): { clientKey: string; deviceName: string; platform: "WEB" } {
  return { clientKey: clientKey(), deviceName: deviceName(), platform: "WEB" };
}

/**
 * Sessions created before browsers sent a clientKey (or by the setup wizard)
 * have no deviceId; link one now. A no-op once a deviceId is stored, and
 * best-effort — the download path calls it again before it needs the id.
 */
export async function ensureDeviceRegistered(): Promise<string | null> {
  const existing = getDeviceId();
  if (existing) return existing;
  if (!(await ensureAccessToken())) return null; // signed out — /auth/login will link it
  try {
    const { data } = await api.POST("/auth/device", { body: deviceLoginFields() });
    if (data?.deviceId) {
      storeDeviceId(data.deviceId);
      return data.deviceId;
    }
  } catch {
    // offline / server down — retried on the next download or boot
  }
  return null;
}
