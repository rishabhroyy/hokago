/** Server identity, login, users, and the static odds and ends Jellyfin clients poke. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { config, serverId, JELLYFIN_VERSION } from "./config.js";
import { clientAuth, realClientIp, withUser } from "./http.js";
import { HttpError, login } from "./upstream.js";
import { userDto } from "./user-dto.js";
import { toJellyfinId } from "./ids.js";

function publicInfo(req: FastifyRequest) {
  return {
    LocalAddress: `${req.protocol}://${req.host}`,
    ServerName: config.serverName,
    Version: JELLYFIN_VERSION,
    ProductName: "Jellyfin Server",
    OperatingSystem: "Linux",
    Id: serverId,
    StartupWizardCompleted: true,
  };
}

// Per-client-IP login limiter. Without HOKAGO_JELLYFIN_SECRET every relayed
// login shares the layer's IP bucket at the API, so one attacker could lock
// out all Infuse logins; filtering here (where the real client IP is known)
// stops a single source long before that bucket fills.
// ponytail: in-memory sliding window, resets on restart — a tripwire, not a quota.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const loginHits = new Map<string, number[]>();
function loginAllowed(ip: string): boolean {
  const now = Date.now();
  const hits = (loginHits.get(ip) ?? []).filter((t) => now - t < LOGIN_WINDOW_MS);
  if (hits.length >= config.loginRateLimit) {
    loginHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  loginHits.set(ip, hits);
  if (loginHits.size > 10_000) {
    for (const [k, v] of loginHits) if (v.every((t) => now - t >= LOGIN_WINDOW_MS)) loginHits.delete(k);
  }
  return true;
}

export function registerSystemRoutes(app: FastifyInstance): void {
  app.get("/", async (_req, reply) => reply.type("text/plain").send("hokago (Jellyfin-compatible API for Infuse)"));

  app.get("/System/Info/Public", async (req) => publicInfo(req));

  app.get("/System/Info", async (req) =>
    withUser(req, async () => ({
      ...publicInfo(req),
      OperatingSystemDisplayName: "Linux",
      HasPendingRestart: false,
      IsShuttingDown: false,
      SupportsLibraryMonitor: false,
      WebSocketPortNumber: config.port ?? 8096,
      CompletedInstallations: [],
      CanSelfRestart: false,
      CanLaunchWebBrowser: false,
      HasUpdateAvailable: false,
      TranscodingTempPath: "",
      CastReceiverApplications: [],
      LogPath: "",
      InternalMetadataPath: "",
      CachePath: "",
      ProgramDataPath: "",
      ItemsByNamePath: "",
      WebPath: "",
      EncoderLocation: "NotFound",
      SystemArchitecture: process.arch === "arm64" ? "Arm64" : "X64",
    })),
  );

  for (const method of ["GET", "POST"] as const) {
    app.route({ method, url: "/System/Ping", handler: async (_req, reply) => reply.type("text/plain").send("Jellyfin Server") });
  }
  app.get("/System/Endpoint", async () => ({ IsLocal: false, IsInNetwork: true }));

  // Never list users: a hokago username is something you know, not something we advertise.
  app.get("/Users/Public", async () => []);

  app.get("/QuickConnect/Enabled", async () => false);

  app.post("/Users/AuthenticateByName", async (req) => {
    const body = (req.body ?? {}) as { Username?: string; Pw?: string; Password?: string };
    const username = (body.Username ?? "").trim();
    const password = body.Pw ?? body.Password ?? "";
    if (!username) throw new HttpError(400, "username required");
    const auth = clientAuth(req);
    // Every Jellyfin client sends a DeviceId; it's what lets a re-login replace
    // the old token instead of piling up never-expiring sessions.
    if (!auth.deviceId) throw new HttpError(400, "DeviceId required");
    if (!loginAllowed(realClientIp(req))) throw new HttpError(429, "too many login attempts");
    const res = await login({
      username,
      password,
      deviceId: auth.deviceId.slice(0, 200),
      ...(auth.device ? { deviceName: auth.device.slice(0, 200) } : {}),
      ...(auth.client ? { client: auth.client.slice(0, 100) } : {}),
      clientIp: realClientIp(req),
    });
    const user = userDto(res, serverId);
    return {
      User: user,
      SessionInfo: {
        Id: toJellyfinId(res.sessionId),
        UserId: user.Id,
        UserName: user.Name,
        Client: auth.client ?? "",
        DeviceId: auth.deviceId ?? "",
        DeviceName: auth.device ?? "",
        ApplicationVersion: auth.version ?? "",
        ServerId: serverId,
        IsActive: true,
        SupportsMediaControl: false,
        SupportsRemoteControl: false,
        PlayableMediaTypes: ["Video"],
        SupportedCommands: [],
        LastActivityDate: new Date().toISOString(),
      },
      AccessToken: res.token,
      ServerId: serverId,
    };
  });

  app.get("/Users/Me", async (req) => withUser(req, async (ctx) => userDto(ctx, serverId)));
  // Infuse asks for its own user by id; we always answer with the token's profile.
  app.get("/Users/:userId", async (req) => withUser(req, async (ctx) => userDto(ctx, serverId)));

  // Session bookkeeping a client sends after login — accepted, nothing to store.
  for (const url of ["/Sessions/Capabilities", "/Sessions/Capabilities/Full"]) {
    app.post(url, async (req, reply) => {
      await withUser(req, async () => undefined);
      return reply.code(204).send();
    });
  }

  app.get("/DisplayPreferences/:id", async (req) => ({
    Id: (req.params as { id: string }).id,
    SortBy: "SortName",
    SortOrder: "Ascending",
    RememberIndexing: false,
    PrimaryImageHeight: 250,
    PrimaryImageWidth: 250,
    CustomPrefs: {},
    ScrollDirection: "Horizontal",
    ShowBackdrop: true,
    RememberSorting: false,
    ShowSidebar: false,
    Client: "emby",
  }));
  app.post("/DisplayPreferences/:id", async (_req, reply) => reply.code(204).send());

  app.get("/Branding/Configuration", async () => ({ LoginDisclaimer: "", CustomCss: "", SplashscreenEnabled: false }));
  app.get("/Branding/Css", async (_req, reply) => reply.type("text/css").send(""));
  app.get("/Branding/Css.css", async (_req, reply) => reply.type("text/css").send(""));
}
