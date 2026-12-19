// Audio player state. The mini-player survives article navigation, so the
// "now playing" track lives in its own global store — independent of the
// reading-pane selection. The actual <audio> element is owned by PlayerBar;
// this store only carries intent (which track, playing or paused, speed).

import { create } from "zustand";

export interface AudioTrack {
  kind: "audio";
  /** The article the audio belongs to — lets the player deep-link back. */
  articleId: number;
  title: string;
  feedTitle: string;
  src: string;
}

export interface TtsTrack {
  kind: "tts";
  /** The article being read aloud — lets the player deep-link back. */
  articleId: number;
  title: string;
  feedTitle: string;
  /** Ordered spoken sentences extracted from the visible article body. */
  sentences: string[];
  /** Optional BCP-47 language hint for voice selection. */
  lang?: string;
  /** Body snapshot key so Reader only highlights when the displayed body matches. */
  bodyVersion: string;
}

export type Track = AudioTrack | TtsTrack;

/** Selectable playback speeds, slowest to fastest. The single source of
 *  truth for what counts as a valid rate — PlayerBar cycles through these. */
export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

const DEFAULT_RATE = 1;

interface PlayerState {
  track: Track | null;
  /** Whether playback should be running (PlayerBar drives the element / TTS). */
  playing: boolean;
  /** Playback speed multiplier, persisted across sessions and shared across audio & TTS. */
  rate: number;
  /** 0-based index of the active sentence when `track.kind === "tts"`. */
  sentenceIndex: number;
  /** Monotonically increasing counter bumped on explicit TTS seeks/restarts. */
  ttsRevision: number;
  /** Persisted Web Speech voice URI (`""` = system/language default). */
  voiceUri: string;
  /** Whether Reader auto-scrolls the active TTS sentence into view. */
  autoScroll: boolean;

  /** Load a track and start playing it. Re-playing the same track toggles. */
  play: (track: Track) => void;
  setPlaying: (v: boolean) => void;
  toggle: () => void;
  setRate: (r: number) => void;
  setSentenceIndex: (index: number, bumpRevision?: boolean) => void;
  stepSentence: (delta: number) => void;
  jumpToSentence: (index: number) => void;
  setVoiceUri: (uri: string) => void;
  setAutoScroll: (enabled: boolean) => void;
  /** Stop playback and tear the player down. */
  close: () => void;
}

const RATE_KEY = "player.rate";
const VOICE_URI_KEY = "player.ttsVoiceUri";
const AUTO_SCROLL_KEY = "player.ttsAutoScroll";

// localStorage is webview-writable and may hold a stale or corrupt value
// (an out-of-range, negative, or non-numeric rate). An invalid playbackRate
// throws on assignment or plays garbled audio, so only accept a known rate.
function loadRate(): number {
  const stored = Number(localStorage.getItem(RATE_KEY));
  return (PLAYBACK_RATES as readonly number[]).includes(stored)
    ? stored
    : DEFAULT_RATE;
}

function loadVoiceUri(): string {
  return localStorage.getItem(VOICE_URI_KEY) ?? "";
}

function loadAutoScroll(): boolean {
  const raw = localStorage.getItem(AUTO_SCROLL_KEY);
  return raw === null ? true : raw !== "false";
}

function clampSentenceIndex(track: Track | null, index: number): number {
  if (track?.kind !== "tts" || track.sentences.length === 0) return 0;
  return Math.max(0, Math.min(track.sentences.length - 1, Math.floor(index)));
}

export const usePlayer = create<PlayerState>((set, get) => ({
  track: null,
  playing: false,
  rate: loadRate(),
  sentenceIndex: 0,
  ttsRevision: 0,
  voiceUri: loadVoiceUri(),
  autoScroll: loadAutoScroll(),

  play: (track) => {
    const cur = get().track;
    if (track.kind === "audio") {
      if (cur && cur.kind === "audio" && cur.src === track.src) {
        set((s) => ({ playing: !s.playing }));
      } else {
        set((s) => ({
          track,
          playing: true,
          sentenceIndex: 0,
          ttsRevision: s.ttsRevision + 1,
        }));
      }
      return;
    }

    if (
      cur &&
      cur.kind === "tts" &&
      cur.articleId === track.articleId &&
      cur.bodyVersion === track.bodyVersion
    ) {
      set((s) => ({ playing: !s.playing }));
    } else {
      set((s) => ({
        track,
        playing: true,
        sentenceIndex: 0,
        ttsRevision: s.ttsRevision + 1,
      }));
    }
  },
  setPlaying: (playing) => set({ playing }),
  toggle: () => set((s) => ({ playing: s.track ? !s.playing : false })),
  setRate: (rate) => {
    // Guard the element's playbackRate: ignore anything off the known list.
    const next = (PLAYBACK_RATES as readonly number[]).includes(rate)
      ? rate
      : DEFAULT_RATE;
    localStorage.setItem(RATE_KEY, String(next));
    set({ rate: next });
  },
  setSentenceIndex: (index, bumpRevision = false) =>
    set((s) => ({
      sentenceIndex: clampSentenceIndex(s.track, index),
      ttsRevision: bumpRevision ? s.ttsRevision + 1 : s.ttsRevision,
    })),
  stepSentence: (delta) =>
    set((s) => {
      if (s.track?.kind !== "tts") return s;
      const next = clampSentenceIndex(s.track, s.sentenceIndex + delta);
      return {
        sentenceIndex: next,
        ttsRevision: s.ttsRevision + 1,
      };
    }),
  jumpToSentence: (index) =>
    set((s) => {
      if (s.track?.kind !== "tts") return s;
      return {
        sentenceIndex: clampSentenceIndex(s.track, index),
        playing: true,
        ttsRevision: s.ttsRevision + 1,
      };
    }),
  setVoiceUri: (uri) => {
    localStorage.setItem(VOICE_URI_KEY, uri);
    set({ voiceUri: uri });
  },
  setAutoScroll: (enabled) => {
    localStorage.setItem(AUTO_SCROLL_KEY, String(enabled));
    set({ autoScroll: enabled });
  },
  close: () =>
    set((s) => ({
      track: null,
      playing: false,
      sentenceIndex: 0,
      ttsRevision: s.ttsRevision + 1,
    })),
}));
