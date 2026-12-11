/**
 * The no-regress rule for watch state, shared by every *implicit* progress
 * writer (playback heartbeats, offline `/watch-state/sync` replays — and so
 * every client riding them: web, native, the Jellyfin layer).
 *
 * Implicit progress may never un-finish an item: once a PlaybackState row is
 * `watched`, a later report can't flip it back to unwatched or move its
 * stored position backwards. A rewatch that starts from 0, a stale offline
 * replay arriving after the item was finished on another device, or a
 * client that reports "watched: false" while scrubbing — none of them lose
 * the finished mark. Only the explicit "mark unwatched" route
 * (`POST /watch-state/:mediaItemId` with watched=false) resets an item.
 */

// Anything past this fraction of the runtime counts as "finished" — matches
// the industry-standard "credits are rolling" heuristic, not literal 100%.
// 0.95 = watching through the credits; a few extra seconds past 90% is the
// difference between "the episode actually ended" and "stopped with scenes
// left", and the watched mark drives rollover + grayed-out episodes.
export const WATCHED_THRESHOLD = 0.95;

export interface StoredProgress {
  watched: boolean;
  positionMs: number;
}

export interface ImplicitProgressReport {
  positionMs: number;
  /** Whether this report on its own reads as finished (position past the threshold). */
  watched: boolean;
  /**
   * The report crossed the finished threshold within its own playback
   * session (the session's previous position was below it). That's what a
   * rewatch completion looks like now that the stored row never drops back
   * to unwatched — it still counts as another play.
   */
  crossedThreshold?: boolean;
}

export interface MergedProgress {
  positionMs: number;
  watched: boolean;
  /** This report is a completion event: bump playCount / lastWatchedAt. */
  completed: boolean;
}

export function mergeImplicitProgress(
  prev: StoredProgress | null,
  report: ImplicitProgressReport,
): MergedProgress {
  const wasWatched = prev?.watched ?? false;
  const completed = report.watched && (!wasWatched || (report.crossedThreshold ?? false));
  if (!prev || !wasWatched) {
    return { positionMs: report.positionMs, watched: report.watched, completed };
  }
  return { positionMs: Math.max(prev.positionMs, report.positionMs), watched: true, completed };
}
