import { randomUUID } from "node:crypto";
import { getConnection } from "./connection.js";

const KEY = "hokago:gpu-sessions";
// A held slot refreshes its timestamp for as long as its ffmpeg runs. A crashed
// holder (SIGKILL, OOM) stops refreshing, and the next acquirer prunes it.
const REFRESH_MS = 60 * 1000;
const STALE_MS = 3 * REFRESH_MS;

const refreshTimers = new Map<string, NodeJS.Timeout>();

/** "live" = someone is watching and waiting; "background" = trickplay, artwork, downloads. */
export type GpuSlotPriority = "live" | "background";

function limit(): number {
  return Math.max(1, Number(process.env.HOKAGO_GPU_SESSION_LIMIT ?? 2));
}

/**
 * Background work leaves one slot free for live playback, so a viewer never
 * queues behind a trickplay sweep. With a limit of 1 there is nothing to
 * reserve and both compete for the single slot.
 */
export function slotLimitFor(priority: GpuSlotPriority, total: number): number {
  return priority === "live" ? total : Math.max(1, total - 1);
}

/**
 * Cross-process GPU concurrent-hw-session budget, shared via valkey between
 * apps/api's live playback transcodes and apps/worker's background
 * trickplay/artwork sweeps and download encodes -- both spawn ffmpeg against
 * the same physical GPU with no other coordination between the two processes, so a background
 * sweep can exhaust the GPU's real concurrent-session capacity right as a
 * live TRANSCODE starts, silently degrading playback.
 *
 * Backed by a valkey sorted set (member = a random id per held slot, score =
 * last refresh) instead of a plain counter so a crashed holder self-heals
 * away via STALE_MS instead of leaking the slot forever.
 *
 * Not perfectly atomic (zcard + zadd is two round-trips, so two concurrent
 * acquirers can occasionally both slip past the count check) -- this is a
 * soft budget, not a hard resource lock, and the cost of occasionally
 * running one session over it for a moment is far cheaper than a Lua script
 * would be worth here.
 *
 * Returns the slot id on success (pass to releaseGpuSlot when the hw-using
 * process exits), or null if `waitMs` elapsed with no slot free -- callers
 * fall back to a CPU-only pass rather than blocking indefinitely.
 */
export async function acquireGpuSlot(waitMs: number, priority: GpuSlotPriority): Promise<string | null> {
  const redis = getConnection();
  const deadline = Date.now() + waitMs;
  const id = randomUUID();
  const max = slotLimitFor(priority, limit());
  for (;;) {
    await redis.zremrangebyscore(KEY, 0, Date.now() - STALE_MS);
    const count = await redis.zcard(KEY);
    if (count < max) {
      await redis.zadd(KEY, Date.now(), id);
      const timer = setInterval(() => void redis.zadd(KEY, Date.now(), id).catch(() => {}), REFRESH_MS);
      timer.unref();
      refreshTimers.set(id, timer);
      return id;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function releaseGpuSlot(id: string | null): Promise<void> {
  if (id === null) return;
  clearInterval(refreshTimers.get(id));
  refreshTimers.delete(id);
  await getConnection().zrem(KEY, id).catch(() => {});
}
