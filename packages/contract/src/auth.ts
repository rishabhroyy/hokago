/** username/password auth, JWT access + opaque refresh token, device registration + TV pairing. */

import { z } from "zod";

export const DevicePlatform = z.enum([
  "WEB",
  "IOS",
  "IPADOS",
  "ANDROID",
  "MACOS",
  "WINDOWS",
  "LINUX",
  "TVOS",
  "ANDROIDTV",
  "GOOGLETV",
]);
export type DevicePlatform = z.infer<typeof DevicePlatform>;

export const RegisterBody = z.object({
  inviteCode: z.string(),
  username: z.string(),
  password: z.string(),
});
export type RegisterBody = z.infer<typeof RegisterBody>;

export const RegisterResponse = z.object({ accountId: z.string() });

export const LoginBody = z.object({
  username: z.string(),
  password: z.string(),
  /** Legacy free-text display label ("web"). Web clients still send this. */
  device: z.string().optional(),
  /**
   * Native-client stable per-install identity (UUID the app generates once and
   * keeps in its secure store). When present the server upserts a Device row
   * for this account and binds the new session to it, so the session shows up
   * under a real device and "revoke device" revokes everything it had.
   */
  clientKey: z.string().optional(),
  deviceName: z.string().optional(),
  platform: DevicePlatform.optional(),
});
export type LoginBody = z.infer<typeof LoginBody>;

export const LoginResponse = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  sessionId: z.string(),
  /** Device row bound to this session — set when clientKey was sent. */
  deviceId: z.string().nullable().default(null),
});

export const RefreshBody = z.object({ refreshToken: z.string() });
export type RefreshBody = z.infer<typeof RefreshBody>;

export const RefreshResponse = z.object({ accessToken: z.string() });

export const RevokedResponse = z.object({ revoked: z.boolean() });

export const ChangePasswordBody = z.object({
  currentPassword: z.string(),
  newPassword: z.string().min(1),
});
export type ChangePasswordBody = z.infer<typeof ChangePasswordBody>;

export const ChangePasswordResponse = z.object({ changed: z.boolean() });

export const SessionSummary = z.object({
  id: z.string(),
  device: z.string().nullable(),
  deviceId: z.string().nullable(),
  platform: DevicePlatform.nullable(),
  userAgent: z.string().nullable(),
  createdAt: z.coerce.date(),
  expiresAt: z.coerce.date(),
  revokedAt: z.coerce.date().nullable(),
  /** Restricted session kind — "jellyfin" for a Jellyfin-client (Infuse) login, null for a normal one. */
  scope: z.string().nullable().default(null),
});

export const SessionParams = z.object({ id: z.string() });

/** A registered client device: a browser or a Jellyfin-layer client (see Device model). */
export const DeviceSummary = z.object({
  id: z.string(),
  name: z.string(),
  platform: DevicePlatform,
  createdAt: z.coerce.date(),
  lastSeenAt: z.coerce.date().nullable(),
});
export type DeviceSummary = z.infer<typeof DeviceSummary>;

export const DeviceParams = z.object({ id: z.string() });

/**
 * Links the current (already-authenticated) session's install to a Device
 * row — the same upsert /auth/login does when clientKey is present, exposed
 * standalone for a session that was established before this device existed
 * (older app version, or a login that raced the bridge). Without this, an
 * install stuck on a deviceId-less session can never unlock device-gated
 * features (downloads) short of a full log-out/log-in.
 */
export const RegisterDeviceBody = z.object({
  clientKey: z.string(),
  deviceName: z.string().optional(),
  platform: DevicePlatform,
});
export type RegisterDeviceBody = z.infer<typeof RegisterDeviceBody>;

export const RegisterDeviceResponse = z.object({ deviceId: z.string() });

// ── TV-style pairing ─────────────────────────────────────────────────────────

/** Unauthenticated TV: request a code to display. */
export const PairingRequestBody = z.object({
  name: z.string().min(1).max(80),
  platform: DevicePlatform,
  /** The TV's stable per-install identity — becomes its Device on approval. */
  clientKey: z.string().optional(),
});
export type PairingRequestBody = z.infer<typeof PairingRequestBody>;

export const PairingRequestResponse = z.object({
  pairingId: z.string(),
  /** 6-digit code shown on screen. */
  code: z.string(),
  expiresAt: z.coerce.date(),
});

/** Authenticated phone/PC: approve a code someone's TV is showing. */
export const PairingVerifyBody = z.object({ code: z.string().min(4).max(8) });
export type PairingVerifyBody = z.infer<typeof PairingVerifyBody>;

export const PairingVerifyResponse = z.object({
  ok: z.boolean(),
  /** The approved TV's Device id — the TV gets this from /status. */
  deviceId: z.string().nullable(),
});

/** Unauthenticated TV: poll until the code is approved, then get a session. */
export const PairingStatusBody = z.object({ pairingId: z.string() });
export type PairingStatusBody = z.infer<typeof PairingStatusBody>;

export const PairingStatusResponse = z.object({
  status: z.enum(["PENDING", "APPROVED", "COMPLETE", "EXPIRED"]),
  /** Minted once, on the first poll after APPROVED — the TV's session tokens. */
  accessToken: z.string().optional(),
  refreshToken: z.string().optional(),
  sessionId: z.string().optional(),
  deviceId: z.string().optional(),
  /**
   * The approving account's username — lets the TV label the new profile in
   * its account switcher before any authenticated call is made.
   */
  username: z.string().optional(),
});

export const CreateInviteBody = z.object({ expiresInDays: z.number().optional() });
export type CreateInviteBody = z.infer<typeof CreateInviteBody>;

export const InviteResponse = z.object({
  code: z.string(),
  expiresAt: z.coerce.date().nullable(),
});

// ── Jellyfin compatibility layer (apps/jellyfin) ────────────────────────────
// The layer is a stateless translator in front of this API. It logs a
// Jellyfin client (Infuse) in with the account password and gets back a
// long-lived, revocable, *scoped* opaque token — the Jellyfin AccessToken the
// client keeps — which it exchanges for short-lived scoped access JWTs. The
// scope makes the API default-deny every write except playback progress and
// watched marks, never admin, bound to one profile.

/**
 * `username` is "alice" (alice's first profile) or "alice/Kids" (that
 * profile of alice's account) — a Jellyfin user is a hokago profile.
 * The real client IP travels in `X-Hokago-Client-Ip`, honored only alongside
 * a matching `X-Hokago-Layer-Secret` (HOKAGO_JELLYFIN_SECRET).
 */
export const JellyfinLoginBody = z.object({
  username: z.string().min(1).max(200),
  password: z.string(),
  /** Jellyfin client DeviceId — stable per install; becomes a Device row. */
  deviceId: z.string().max(200).optional(),
  /** Jellyfin client Device name, e.g. "Apple TV". */
  deviceName: z.string().max(200).optional(),
  /** Jellyfin client name, e.g. "Infuse". */
  client: z.string().max(100).optional(),
});
export type JellyfinLoginBody = z.infer<typeof JellyfinLoginBody>;

export const JellyfinIdentity = z.object({
  sessionId: z.string(),
  accountId: z.string(),
  username: z.string(),
  profileId: z.string(),
  profileName: z.string(),
});
export type JellyfinIdentity = z.infer<typeof JellyfinIdentity>;

export const JellyfinLoginResponse = JellyfinIdentity.extend({
  /** Long-lived scoped opaque token (the Jellyfin AccessToken). Never rotates; revocable from the sessions list. */
  token: z.string(),
});
export type JellyfinLoginResponse = z.infer<typeof JellyfinLoginResponse>;

export const JellyfinTokenBody = z.object({ token: z.string().min(1).max(200) });
export type JellyfinTokenBody = z.infer<typeof JellyfinTokenBody>;

export const JellyfinTokenResponse = JellyfinIdentity.extend({
  /** Short-lived scoped access JWT (scope + profileId claims). */
  accessToken: z.string(),
  expiresInSec: z.number().int(),
});
export type JellyfinTokenResponse = z.infer<typeof JellyfinTokenResponse>;

export const ErrorResponse = z.object({ error: z.string() });
