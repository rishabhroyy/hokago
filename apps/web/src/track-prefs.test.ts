import { test } from "node:test";
import assert from "node:assert/strict";
import type { AudioTrackInfo, SubtitleTrackInfo } from "@hokago/contract/media-files";
import { languageKey, trackLanguage } from "./language-names";
import { burnInTrack, matchAudioPref, matchSubtitlePref } from "./track-prefs";

const a = (streamIndex: number, lang: string | null, title: string | null = null, isDefault = false): AudioTrackInfo => ({ streamIndex, codec: "aac", lang, title, isDefault });
const s = (id: string, lang: string | null, title: string | null = null, forced = false): SubtitleTrackInfo =>
  ({ id, lang, title, format: "ASS", forced, sdh: false, requiresBurnIn: false }) as SubtitleTrackInfo;

test("every common spelling of a language normalizes to one key", () => {
  for (const x of ["ja", "jpn", "jp", "JA-JP", "Japanese", "japanese"]) assert.equal(languageKey(x), "japanese", x);
  for (const x of ["en", "eng", "en-US", "English"]) assert.equal(languageKey(x), "english", x);
  assert.equal(languageKey("ger"), languageKey("deu"));
  assert.equal(languageKey("und"), null);
  assert.equal(languageKey("Commentary"), null);
  assert.equal(trackLanguage(null, "Japanese 2.0"), "japanese");
  assert.equal(trackLanguage(null, "English [Dub]"), "english");
  assert.equal(trackLanguage(null, "Opus 2.0"), null);
});

test("audio pref finds its language in a file that tags it differently, ignoring the old file's index", () => {
  const pref = { streamIndex: 2, id: null, lang: "jpn", title: null };
  // In this file index 2 is the English dub, and Japanese is tagged "ja".
  const tracks = [a(1, "ja"), a(2, "eng", null, true)];
  assert.equal(matchAudioPref(tracks, pref)?.streamIndex, 1);
  // Untagged, but titled.
  assert.equal(matchAudioPref([a(1, null, "English", true), a(2, null, "Japanese 2.0")], pref)?.streamIndex, 2);
  // Language absent from the file: no match, the file's default applies.
  assert.equal(matchAudioPref([a(1, "eng", null, true)], pref), undefined);
  // Two Japanese tracks: the remembered title wins (main track over commentary).
  const two = [a(1, "jpn", "Commentary"), a(2, "jpn", "Main")];
  assert.equal(matchAudioPref(two, { streamIndex: null, id: null, lang: "ja", title: "Main" })?.streamIndex, 2);
});

test("subtitle pref matches by normalized language and prefers full subs over forced", () => {
  const pref = { id: "other-file-track", lang: "en", title: null };
  assert.equal(matchSubtitlePref([s("x", "eng", "Signs", true), s("y", "eng", "Full")], pref)?.id, "y");
  assert.equal(matchSubtitlePref([s("x", "spa"), s("y", null, "English")], pref)?.id, "y");
});

test("burnInTrack: image subs are burned only when clearly wanted", () => {
  const pgs = (id: string, lang: string, forced = false) => ({ ...s(id, lang, null, forced), format: "PGS", requiresBurnIn: true }) as SubtitleTrackInfo;
  const imageOnly = [pgs("signs", "eng", true), pgs("full", "eng")];
  // No preference, no text subs: the main (non-forced) image track.
  assert.equal(burnInTrack(imageOnly, undefined)?.id, "full");
  // Subs off: never.
  assert.equal(burnInTrack(imageOnly, null), undefined);
  // Text subs exist and no preference: they ride along as sidecars, nothing burned.
  assert.equal(burnInTrack([s("txt", "eng"), pgs("full", "eng")], undefined), undefined);
  // Preferred language only exists as an image track: burn it.
  assert.equal(burnInTrack([s("txt", "spa"), pgs("full", "eng")], { id: "x", lang: "en", title: null })?.id, "full");
  // Preferred language isn't in the file: don't burn some other language in.
  assert.equal(burnInTrack([pgs("full", "jpn")], { id: "x", lang: "en", title: null }), undefined);
});
