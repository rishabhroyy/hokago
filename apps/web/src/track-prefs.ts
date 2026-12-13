// Browser-side "usual" track preference for audio + subtitles, persisted to
// localStorage. The player applies it as the default for every file and falls
// back to the file's own default when the remembered track doesn't exist there.

import type { AudioTrackInfo, SubtitleTrackInfo } from "@hokago/contract/media-files";
import { trackLanguage } from "./language-names";

const STORAGE_KEY = "hokago:trackPrefs";

/** Audio choice. streamIndex = server track (TRANSCODE/REMUX menu); id = vidstack
 *  native track id (DIRECT_PLAY native menu); title/lang cover both. */
export interface AudioPref {
  streamIndex: number | null;
  id: string | null;
  lang: string | null;
  title: string | null;
}

/** Subtitle choice. A null *pref* means "subs off"; undefined means the user
 *  never picked (file's own default — first renderable — applies). */
export interface SubtitlePref {
  id: string;
  lang: string | null;
  title: string | null;
}

export interface TrackPrefs {
  audio: AudioPref | null;
  /** undefined = unset (default), null = off, otherwise a remembered track. */
  subtitle: SubtitlePref | null | undefined;
  /** undefined = unset (the device profile's default caps apply). */
  quality: QualityPref | null | undefined;
  /** null = unset (the browser default, 1). Volume level 0–1. */
  volume: number | null;
}

/** Encode caps for a quality selection — merged into the device profile on /start and sent to /quality on change. Null caps = "Original" (no forced caps, the decider picks the easiest tier). */
export interface QualityPref {
  label: string;
  maxWidth: number | null;
  maxHeight: number | null;
  maxVideoBitrateKbps: number | null;
}

export function loadTrackPrefs(): TrackPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { audio: null, subtitle: undefined, quality: undefined, volume: null };
    const parsed = JSON.parse(raw) as Partial<TrackPrefs>;
    return {
      audio: parsed.audio ?? null,
      // Distinguish "never set" (missing key → undefined) from "turned off"
      // (stored null) so a fresh user still gets the file's default subtitle.
      subtitle: parsed.subtitle === undefined ? undefined : parsed.subtitle,
      quality: parsed.quality === undefined ? undefined : parsed.quality,
      volume: typeof parsed.volume === "number" ? parsed.volume : null,
    };
  } catch {
    return { audio: null, subtitle: undefined, quality: undefined, volume: null };
  }
}

function persist(prefs: TrackPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Quota / private mode — best effort.
  }
}

export function saveAudioPref(pref: AudioPref | null): void {
  const prefs = loadTrackPrefs();
  prefs.audio = pref;
  persist(prefs);
}

export function saveSubtitlePref(pref: SubtitlePref | null): void {
  const prefs = loadTrackPrefs();
  prefs.subtitle = pref;
  persist(prefs);
}

export function saveQualityPref(pref: QualityPref): void {
  const prefs = loadTrackPrefs();
  prefs.quality = pref;
  persist(prefs);
}

export function saveVolumePref(volume: number): void {
  const prefs = loadTrackPrefs();
  prefs.volume = volume;
  persist(prefs);
}

const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

/** Best matching audio track for the remembered preference. */
export function matchAudioPref(
  tracks: AudioTrackInfo[],
  pref: AudioPref | null | undefined,
): AudioTrackInfo | undefined {
  if (!pref || tracks.length === 0) return undefined;
  // Language first, normalized ("jpn" = "ja" = "Japanese"): a stream index or
  // title from another file means nothing here. Within that language, the
  // same title/index picks between e.g. the main track and a commentary.
  const want = trackLanguage(pref.lang, pref.title);
  if (want) {
    const same = tracks.filter((t) => trackLanguage(t.lang, t.title) === want);
    if (same.length === 0) return undefined; // not in this file: its own default applies
    return (
      same.find((t) => pref.title && norm(t.title) === norm(pref.title)) ??
      same.find((t) => t.streamIndex === pref.streamIndex) ??
      same.find((t) => t.isDefault) ??
      same[0]
    );
  }
  // No language on the preference: exact title, then the index (same file).
  return tracks.find((t) => pref.title && norm(t.title) === norm(pref.title)) ?? tracks.find((t) => pref.streamIndex != null && t.streamIndex === pref.streamIndex);
}

/** Best matching subtitle track for the remembered preference. */
export function matchSubtitlePref(
  tracks: SubtitleTrackInfo[],
  pref: SubtitlePref | null | undefined,
): SubtitleTrackInfo | undefined {
  if (!pref || tracks.length === 0) return undefined;
  // Track ids are per file, so an id hit means this is the same file.
  const byId = tracks.find((t) => t.id === pref.id);
  if (byId) return byId;
  const want = trackLanguage(pref.lang, pref.title);
  if (want) {
    const same = tracks.filter((t) => trackLanguage(t.lang, t.title) === want);
    // Same title ("Full", "Signs & Songs") if there is one, else full subs over forced.
    return same.find((t) => pref.title && norm(t.title) === norm(pref.title)) ?? same.find((t) => !t.forced) ?? same[0];
  }
  return tracks.find((t) => pref.title && norm(t.title) === norm(pref.title));
}

/**
 * Image subtitles (PGS/VobSub) can't ride along as a sidecar, so a transcoded
 * download burns one in — permanently, so only when it's clearly wanted:
 * the preferred subtitle is an image track, or there's no preference and the
 * file has no text subtitles at all. Subs turned off → never.
 */
export function burnInTrack(tracks: SubtitleTrackInfo[], pref: SubtitlePref | null | undefined): SubtitleTrackInfo | undefined {
  if (pref === null) return undefined;
  const images = tracks.filter((t) => t.requiresBurnIn);
  if (images.length === 0) return undefined;
  if (pref) {
    const preferred = matchSubtitlePref(tracks, pref);
    return preferred?.requiresBurnIn ? preferred : undefined;
  }
  if (tracks.some((t) => !t.requiresBurnIn)) return undefined;
  return images.find((t) => !t.forced) ?? images[0];
}
