import { PrismaClient } from "@hokago/db";
import { broadcastPresence } from "./presence.js";
import { broadcastParty } from "./party-events.js";
import { stopSession } from "./playback-routes.js";
import { loadContinueWatching } from "./continue-watching.js";
import {
  HeartbeatBody,
  HeartbeatResponse,
  StopResponse,
  ContinueWatchingQuery,
  ContinueWatchingResponse,
  WatchHistoryQuery,
  WatchHistoryResponse,
  SetWatchedParams,
  SetWatchedBody,
  SetWatchedResponse,
  WatchStateSyncBody,
  WatchStateSyncResponse,
  ErrorResponse,
} from "@hokago/contract/playback";
import { PlaybackSessionParams } from "@hokago/contract/playback";
import type { ZodFastifyInstance } from "./fastify-zod.js";
import { WATCHED_THRESHOLD, mergeImplicitProgress } from "./watch-progress.js";

const db = new PrismaClient();

// Watch time credited per heartbeat is position delta — a forward seek between
// heartbeats would otherwise count as watch time. 10s heartbeats mean any
// delta over ~10s is a seek; 2 minutes is a generous ceiling that still
// absorbs pause/seek slop without crediting a whole jump.
const MAX_HEARTBEAT_CREDIT_MS = 120_000;

/** Server-local calendar day for `date` — the WatchDay aggregation key. */
function dayStart(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** / — PlaybackState updates live during playback, continue-watching, next-episode rollover. */
async function ownsProfile(accountId: string, profileId: string): Promise<boolean> {
  return (await db.profile.count({ where: { id: profileId, accountId } })) > 0;
}

export async function registerWatchStateRoutes(app: ZodFastifyInstance): Promise<void> {
  app.post(
    "/playback/:sessionId/heartbeat",
    {
      preHandler: app.authenticate,
      schema: {
        params: PlaybackSessionParams,
        body: HeartbeatBody,
        response: { 200: HeartbeatResponse, 404: ErrorResponse },
      },
    },
    async (req, reply) => {
      // partyMember included so a party member's heartbeats flow straight
      // into the party (position + liveness) in the same transaction.
      const session = await db.playbackSession.findUnique({
        where: { id: req.params.sessionId },
        include: { partyMember: true, profile: { select: { accountId: true } } },
      });
      // Only the owning account may drive a session; a scoped token only its own profile's.
      if (
        !session ||
        session.profile.accountId !== req.accountId ||
        (req.scopeProfileId && session.profileId !== req.scopeProfileId)
      ) {
        return reply.code(404).send({ error: "session not found" });
      }

      const { positionMs, durationMs } = req.body;
      const now = new Date();

      // Heartbeats carry the player's stream-relative duration; old clients
      // reported the *remaining* time, and remux/transcode streams can
      // legitimately report a different span than the file. The probed file
      // duration is ground truth: when the report disagrees with it by more
      // than a minute, store the file's duration instead — a polluted
      // duration would otherwise poison the watched ratio (marking an
      // episode watched mid-file or never watched at all) and every
      // subsequent resume decision.
      const mediaFile = await db.mediaFile.findUnique({
        where: { id: session.mediaFileId },
        select: { durationMs: true },
      });
      const fileDurationMs = mediaFile?.durationMs && mediaFile.durationMs > 0 ? mediaFile.durationMs : null;
      const trustedDurationMs =
        fileDurationMs != null && (durationMs == null || Math.abs(durationMs - fileDurationMs) > 60_000)
          ? fileDurationMs
          : durationMs;
      const reportWatched = trustedDurationMs ? positionMs / trustedDurationMs >= WATCHED_THRESHOLD : false;
      const crossedThreshold =
        reportWatched && trustedDurationMs ? session.positionMs / trustedDurationMs < WATCHED_THRESHOLD : false;

      // Watch-time credit: delta since the last persisted position, capped so
      // a forward seek between heartbeats doesn't count as watched time.
      const deltaMs = Math.max(0, Math.min(positionMs - session.positionMs, MAX_HEARTBEAT_CREDIT_MS));

      const prevState = await db.playbackState.findUnique({
        where: { profileId_mediaItemId: { profileId: session.profileId, mediaItemId: session.mediaItemId } },
      });
      // No-regress: a heartbeat never un-finishes a watched item (rewatching
      // from 0 keeps the mark) — see watch-progress.ts.
      const merged = mergeImplicitProgress(prevState, { positionMs, watched: reportWatched, crossedThreshold });
      const watched = merged.watched;
      const completed = merged.completed;
      const day = dayStart(now);

      await db.$transaction([
        db.playbackSession.update({
          where: { id: session.id },
          data: { positionMs, lastHeartbeatAt: now },
        }),
        db.playbackState.upsert({
          where: { profileId_mediaItemId: { profileId: session.profileId, mediaItemId: session.mediaItemId } },
          create: {
            profileId: session.profileId,
            mediaItemId: session.mediaItemId,
            positionMs: merged.positionMs,
            durationMs: trustedDurationMs,
            watched,
            playCount: completed ? 1 : 0,
            lastWatchedAt: completed ? now : null,
          },
          update: {
            positionMs: merged.positionMs,
            durationMs: trustedDurationMs,
            watched,
            ...(completed
              ? { playCount: { increment: 1 }, lastWatchedAt: now }
              : {}),
          },
        }),
        db.watchDay.upsert({
          where: {
            profileId_mediaItemId_date: { profileId: session.profileId, mediaItemId: session.mediaItemId, date: day },
          },
          create: {
            profileId: session.profileId,
            mediaItemId: session.mediaItemId,
            date: day,
            watchedMs: deltaMs,
            firstStartedAt: now,
            lastEndedAt: now,
            completions: completed ? 1 : 0,
          },
          update: {
            watchedMs: { increment: deltaMs },
            lastEndedAt: now,
            ...(completed ? { completions: { increment: 1 } } : {}),
          },
        }),
        ...(session.partyMember
          ? [
              db.partyMember.update({
                where: {
                  partyId_profileId: { partyId: session.partyMember.partyId, profileId: session.profileId },
                },
                data: { positionMs, reportedAt: now },
              }),
            ]
          : []),
      ]);

      await broadcastPresence();
      if (session.partyMember) await broadcastParty(db, session.partyMember.partyId);
      return { ok: true, watched };
    },
  );

  app.post(
    "/playback/:sessionId/stop",
    {
      preHandler: app.authenticate,
      schema: { params: PlaybackSessionParams, response: { 200: StopResponse, 404: ErrorResponse } },
    },
    async (req, reply) => {
      const session = await db.playbackSession.findUnique({
        where: { id: req.params.sessionId },
        include: { partyMember: true, profile: { select: { accountId: true } } },
      });
      // Only the owning account may drive a session; a scoped token only its own profile's.
      if (
        !session ||
        session.profile.accountId !== req.accountId ||
        (req.scopeProfileId && session.profileId !== req.scopeProfileId)
      ) {
        return reply.code(404).send({ error: "session not found" });
      }

      // Kills the session's ffmpeg child (if any) and frees its transcode
      // slot — without this every stopped playback leaves ffmpeg running.
      await stopSession(session.id);

      // Unlink the party membership so the member list stops showing this
      // session; the member itself stays until their own /leave or the reaper.
      if (session.partyMember) {
        await db.partyMember.update({
          where: {
            partyId_profileId: { partyId: session.partyMember.partyId, profileId: session.profileId },
          },
          data: { sessionId: null, reportedAt: new Date() },
        });
        await broadcastParty(db, session.partyMember.partyId);
      }
      await broadcastPresence();
      return { ok: true };
    },
  );

  // Manual watched-marking from the right-click menu — idempotent upsert on
  // the same PlaybackState row heartbeats write. Marking watched bumps the
  // play count (once); unwatching clears position + count so the item reads
  // as never started. No watchDay credit either way — that's real watch time.
  app.post(
    "/watch-state/:mediaItemId",
    {
      preHandler: app.authenticate,
      schema: {
        params: SetWatchedParams,
        body: SetWatchedBody,
        response: { 200: SetWatchedResponse, 404: ErrorResponse },
      },
    },
    async (req, reply) => {
      const { profileId, watched } = req.body;
      if (!(await ownsProfile(req.accountId!, profileId))) {
        return reply.code(404).send({ error: "profile not found" });
      }
      const item = await db.mediaItem.findUnique({
        where: { id: req.params.mediaItemId },
        select: { id: true },
      });
      if (!item) return reply.code(404).send({ error: "media item not found" });

      const prev = await db.playbackState.findUnique({
        where: { profileId_mediaItemId: { profileId, mediaItemId: item.id } },
      });

      if (watched) {
        const completed = !(prev?.watched ?? false);
        await db.playbackState.upsert({
          where: { profileId_mediaItemId: { profileId, mediaItemId: item.id } },
          create: {
            profileId,
            mediaItemId: item.id,
            positionMs: 0,
            durationMs: prev?.durationMs ?? null,
            watched: true,
            playCount: 1,
            lastWatchedAt: new Date(),
          },
          update: {
            watched: true,
            ...(completed ? { playCount: { increment: 1 }, lastWatchedAt: new Date() } : {}),
          },
        });
      } else {
        await db.playbackState.upsert({
          where: { profileId_mediaItemId: { profileId, mediaItemId: item.id } },
          create: {
            profileId,
            mediaItemId: item.id,
            positionMs: 0,
            watched: false,
            playCount: 0,
            lastWatchedAt: null,
          },
          update: { watched: false, positionMs: 0, playCount: 0, lastWatchedAt: null },
        });
      }

      return { ok: true, watched };
    },
  );

  app.get(
    "/watch-history",
    {
      preHandler: app.authenticate,
      schema: { querystring: WatchHistoryQuery, response: { 200: WatchHistoryResponse, 404: ErrorResponse } },
    },
    async (req, reply) => {
      const { profileId, mediaItemId } = req.query;

      // Watch state is per-profile; only allow querying a profile this
      // account owns (mirrors the profiles routes' ownership rule).
      const owned = await db.profile.findFirst({
        where: { id: profileId, accountId: req.accountId },
        select: { id: true },
      });
      if (!owned) return reply.code(404).send({ error: "profile not found" });

      const rows = await db.watchDay.findMany({
        where: { profileId, mediaItemId },
        orderBy: { date: "desc" },
        select: {
          date: true,
          watchedMs: true,
          firstStartedAt: true,
          lastEndedAt: true,
          completions: true,
        },
      });
      return rows;
    },
  );

  app.get(
    "/continue-watching",
    {
      preHandler: app.authenticate,
      schema: { querystring: ContinueWatchingQuery, response: { 200: ContinueWatchingResponse, 404: ErrorResponse } },
    },
    async (req, reply) => {
      if (!(await ownsProfile(req.accountId!, req.query.profileId))) {
        return reply.code(404).send({ error: "profile not found" });
      }
      return loadContinueWatching(db, req.query.profileId);
    },
  );

  // Offline watch-state replay: the offline web app plays a downloaded item with
  // no network, records progress locally, then pushes the whole batch back on
  // reconnect. Plain upserts against the same PlaybackState rows heartbeats
  // write — no watchDay credit (that's real-time watch time only).
  app.post(
    "/watch-state/sync",
    {
      preHandler: app.authenticate,
      schema: { body: WatchStateSyncBody, response: { 200: WatchStateSyncResponse, 404: ErrorResponse } },
    },
    async (req, reply) => {
      const { profileId, entries } = req.body;
      const owned = await db.profile.findFirst({
        where: { id: profileId, accountId: req.accountId },
        select: { id: true },
      });
      if (!owned) return reply.code(404).send({ error: "profile not found" });

      // Offline replays are implicit progress: a stale "unwatched / 5 min in"
      // arriving after the item was finished elsewhere must not un-finish it.
      const prevStates = await db.playbackState.findMany({
        where: { profileId, mediaItemId: { in: entries.map((e) => e.mediaItemId) } },
        select: { mediaItemId: true, watched: true, positionMs: true },
      });
      const prevById = new Map(prevStates.map((p) => [p.mediaItemId, p]));
      await db.$transaction(
        entries.map((e) => {
          const prev = prevById.get(e.mediaItemId) ?? null;
          const merged = mergeImplicitProgress(prev, { positionMs: e.positionMs, watched: e.watched ?? false });
          return db.playbackState.upsert({
            where: { profileId_mediaItemId: { profileId, mediaItemId: e.mediaItemId } },
            create: {
              profileId,
              mediaItemId: e.mediaItemId,
              positionMs: e.positionMs,
              durationMs: e.durationMs ?? null,
              watched: e.watched ?? false,
              playCount: e.watched ? 1 : 0,
              lastWatchedAt: e.watched ? (e.lastWatchedAt ?? new Date()) : null,
            },
            update: {
              positionMs: merged.positionMs,
              ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
              ...(e.watched !== undefined ? { watched: merged.watched } : {}),
              ...(e.watched && e.lastWatchedAt !== undefined ? { lastWatchedAt: e.lastWatchedAt } : {}),
            },
          });
        }),
      );
      return { synced: entries.length };
    },
  );
}
