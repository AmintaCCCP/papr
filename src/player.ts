// Audio player state. The mini-player survives article navigation, so the
// "now playing" track lives in its own global store — independent of the
// reading-pane selection. The actual <audio> element is owned by PlayerBar;
// this store carries intent (which track, playing or paused, speed), shared
// playback clock / seek bridge for Listen-and-Read, per-episode resume
// positions, Up Next queue, and sleep timer state.

import { create } from "zustand";
import * as api from "./api";
import {
  flushReadingSession,
  isReadingAnalyticsTrackingPaused,
  setActiveAudioPlayback,
  subscribeTrackingPaused,
} from "./lib/readingSessionTracker";
import type { PodcastChapter, PodcastTranscriptCue } from "./types";

export type PodcastTranscriptStatus =
  "idle" | "loading" | "ready" | "empty" | "error";

export interface PodcastTranscriptCacheEntry {
  status: PodcastTranscriptStatus;
  cues: PodcastTranscriptCue[];
}

export interface AudioTrack {
  kind: "audio";
  /** The article the audio belongs to — lets the player deep-link back. */
  articleId: number;
  /** Optional feed ID so auto-play next can advance within the same podcast. */
  feedId?: number;
  title: string;
  feedTitle: string;
  src: string;
  /** Optional episode or podcast cover artwork URL (used by Media Session). */
  artwork?: string | null;
  /** Optional known episode duration in seconds. */
  durationSecs?: number | null;
  /** Optional resolved episode chapters for quick chapter jumping in PlayerBar. */
  chapters?: PodcastChapter[];
}

export interface TtsTrack {
  kind: "tts";
  /** The article being read aloud — lets the player deep-link back to Reader. */
  articleId?: number;
  /** The AI briefing being read aloud — lets the player deep-link back to AIBriefingView. */
  briefingId?: number;
  title: string;
  feedTitle: string;
  /** Ordered spoken sentences extracted from the visible body. */
  sentences: string[];
  /** Optional BCP-47 language hint for voice selection. */
  lang?: string;
  /** Body snapshot key so Reader / AIBriefingView only highlights when the displayed body matches. */
  bodyVersion: string;
}

export type Track = AudioTrack | TtsTrack;

export type SleepTimerState =
  null | { mode: "countdown"; endsAt: number } | { mode: "end_of_episode" };

/** Selectable playback speed presets, slowest to fastest. */
export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5] as const;
export const MIN_PLAYBACK_RATE = 0.5;
export const MAX_PLAYBACK_RATE = 2.5;
export const PLAYBACK_RATE_STEP = 0.05;

const DEFAULT_RATE = 1;
const DEFAULT_VOLUME = 1;
const FALLBACK_UNMUTE_VOLUME = 0.7;
const RATE_KEY = "player.rate";
const VOLUME_KEY = "player.volume";
const MUTED_KEY = "player.muted";
const VOICE_URI_KEY = "player.ttsVoiceUri";
const AUTO_SCROLL_KEY = "player.ttsAutoScroll";
const CAPTIONS_ENABLED_KEY = "player.captionsEnabled";
const POSITIONS_KEY = "player.positions";
const QUEUE_KEY = "player.queue";
const MAX_SAVED_POSITIONS = 200;
const NEAR_END_CLEAR_SECS = 15;
const SERVER_SYNC_THROTTLE_MS = 10_000;

interface StoredPosition {
  positionSecs: number;
  updatedAt: number;
}

const lastServerSyncAt = new Map<number, number>();
let transcriptRequestSeq = 0;

interface PlayerState {
  track: Track | null;
  /** Whether playback should be running (PlayerBar drives the element / TTS). */
  playing: boolean;
  /** Playback speed multiplier, persisted across sessions and shared across audio & TTS. */
  rate: number;
  /** Output volume in [0, 1], persisted across sessions and shared across audio & TTS. */
  volume: number;
  /** Whether output is muted, persisted across sessions. */
  muted: boolean;
  /** Shared audio playback clock in seconds (mirrored from <audio> by PlayerBar). */
  currentTime: number;
  /** Shared audio duration in seconds (mirrored from <audio> by PlayerBar). */
  duration: number;
  /** Pending seek target in seconds, consumed by PlayerBar when seekRevision bumps. */
  seekTarget: number | null;
  /** Monotonically increasing counter bumped on every explicit audio seek request. */
  seekRevision: number;
  /** Up Next podcast queue, persisted across sessions. */
  queue: AudioTrack[];
  /** Active sleep timer, or null when off. */
  sleepTimer: SleepTimerState;
  /** 0-based index of the active sentence when `track.kind === "tts"`. */
  sentenceIndex: number;
  /** Monotonically increasing counter bumped on explicit TTS seeks/restarts. */
  ttsRevision: number;
  /** Persisted Web Speech voice URI (`""` = system/language default). */
  voiceUri: string;
  /** Whether Reader auto-scrolls the active TTS sentence into view. */
  autoScroll: boolean;
  /** Whether the attached podcast live caption strip is enabled (persisted, default true). */
  captionsEnabled: boolean;
  /** Per-articleId cached podcast transcript cues and loading status. */
  transcriptCache: Record<number, PodcastTranscriptCacheEntry>;

  /** Load a track and start playing it. Re-playing the same track toggles. */
  play: (track: Track) => void;
  /** Load (if needed) an audio track, start playback, and seek to `seconds`. */
  playAndSeek: (track: AudioTrack, seconds: number) => void;
  setPlaying: (v: boolean) => void;
  toggle: () => void;
  setRate: (r: number) => void;
  setVolume: (v: number) => void;
  setMuted: (m: boolean) => void;
  toggleMuted: () => void;
  setCurrentTime: (time: number) => void;
  setDuration: (duration: number) => void;
  seekTo: (seconds: number) => void;
  clearSeekTarget: () => void;
  savePosition: (
    articleId: number,
    seconds: number,
    duration?: number,
    options?: { immediate?: boolean },
  ) => void;
  getSavedPosition: (articleId: number) => number | null;
  syncSavedPosition: (articleId: number) => Promise<number | null>;
  clearSavedPosition: (articleId: number) => void;
  enqueue: (track: AudioTrack) => void;
  enqueueNext: (track: AudioTrack) => void;
  removeFromQueue: (articleId: number) => void;
  moveQueueItem: (fromIndex: number, toIndex: number) => void;
  clearQueue: () => void;
  playNextFromQueue: () => boolean;
  setSleepTimerMinutes: (minutes: number) => void;
  setSleepTimerEndOfEpisode: () => void;
  clearSleepTimer: () => void;
  setSentenceIndex: (index: number, bumpRevision?: boolean) => void;
  stepSentence: (delta: number) => void;
  jumpToSentence: (index: number) => void;
  setVoiceUri: (uri: string) => void;
  setAutoScroll: (enabled: boolean) => void;
  setCaptionsEnabled: (enabled: boolean) => void;
  toggleCaptions: () => void;
  loadPodcastTranscript: (articleId: number) => Promise<void>;
  clearTranscriptCache: () => void;
  /** Update chapters on the active audio track when chapters resolve asynchronously. */
  setTrackChapters: (articleId: number, chapters: PodcastChapter[]) => void;
  /** Stop playback and tear the player down. */
  close: () => void;
}

function normalizeRate(raw: number): number | null {
  if (!Number.isFinite(raw)) return null;
  if (raw < MIN_PLAYBACK_RATE || raw > MAX_PLAYBACK_RATE) return null;
  const steps = Math.round(raw / PLAYBACK_RATE_STEP);
  const rounded = Number((steps * PLAYBACK_RATE_STEP).toFixed(2));
  return Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, rounded));
}

// localStorage is webview-writable and may hold a stale or corrupt value
// (an out-of-range, negative, or non-numeric rate). An invalid playbackRate
// throws on assignment or plays garbled audio, so clamp & quantize to 0.05.
function loadRate(): number {
  const raw = localStorage.getItem(RATE_KEY);
  if (raw === null || raw.trim() === "") return DEFAULT_RATE;
  const parsed = Number(raw);
  return normalizeRate(parsed) ?? DEFAULT_RATE;
}

function normalizeVolume(raw: number): number | null {
  if (!Number.isFinite(raw)) return null;
  if (raw < 0 || raw > 1) return null;
  return Number(raw.toFixed(2));
}

function loadVolume(): number {
  const raw = localStorage.getItem(VOLUME_KEY);
  if (raw === null || raw.trim() === "") return DEFAULT_VOLUME;
  const parsed = Number(raw);
  return normalizeVolume(parsed) ?? DEFAULT_VOLUME;
}

function loadMuted(): boolean {
  const raw = localStorage.getItem(MUTED_KEY);
  return raw === "true";
}

let lastNonZeroVolume = FALLBACK_UNMUTE_VOLUME;

function loadVoiceUri(): string {
  return localStorage.getItem(VOICE_URI_KEY) ?? "";
}

function loadAutoScroll(): boolean {
  const raw = localStorage.getItem(AUTO_SCROLL_KEY);
  return raw === null ? true : raw !== "false";
}

function loadCaptionsEnabled(): boolean {
  const raw = localStorage.getItem(CAPTIONS_ENABLED_KEY);
  return raw === null ? true : raw !== "false";
}

function loadPositions(): Record<string, StoredPosition> {
  try {
    const raw = localStorage.getItem(POSITIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, StoredPosition> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        out[k] = { positionSecs: v, updatedAt: 0 };
      } else if (
        v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        typeof (v as StoredPosition).positionSecs === "number" &&
        Number.isFinite((v as StoredPosition).positionSecs) &&
        (v as StoredPosition).positionSecs >= 0
      ) {
        const ts =
          typeof (v as StoredPosition).updatedAt === "number" &&
          Number.isFinite((v as StoredPosition).updatedAt)
            ? (v as StoredPosition).updatedAt
            : 0;
        out[k] = {
          positionSecs: (v as StoredPosition).positionSecs,
          updatedAt: ts,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writePositions(map: Record<string, StoredPosition>): void {
  try {
    const keys = Object.keys(map);
    if (keys.length > MAX_SAVED_POSITIONS) {
      const excess = keys.length - MAX_SAVED_POSITIONS;
      for (let i = 0; i < excess; i++) {
        delete map[keys[i]];
      }
    }
    localStorage.setItem(POSITIONS_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors.
  }
}

function pushPositionToBackend(
  articleId: number,
  seconds: number,
  duration: number | undefined,
  updatedAt: number,
  immediate: boolean,
): void {
  let saveFn: typeof api.savePlaybackPosition | undefined;
  try {
    saveFn = api.savePlaybackPosition;
  } catch {
    return;
  }
  if (typeof saveFn !== "function") return;
  const now = Date.now();
  const prev = lastServerSyncAt.get(articleId) ?? 0;
  if (!immediate && now - prev < SERVER_SYNC_THROTTLE_MS) {
    return;
  }
  lastServerSyncAt.set(articleId, now);
  const cleanDur =
    duration !== undefined && Number.isFinite(duration) && duration > 0
      ? duration
      : null;
  void saveFn(articleId, seconds, cleanDur, updatedAt).catch(() => {});
}

function loadQueue(): AudioTrack[] {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is AudioTrack =>
        item &&
        typeof item === "object" &&
        item.kind === "audio" &&
        typeof item.articleId === "number" &&
        typeof item.title === "string" &&
        typeof item.feedTitle === "string" &&
        typeof item.src === "string",
    );
  } catch {
    return [];
  }
}

function writeQueue(queue: AudioTrack[]): void {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  } catch {
    // Ignore storage quota errors.
  }
}

function clampSentenceIndex(track: Track | null, index: number): number {
  if (track?.kind !== "tts" || track.sentences.length === 0) return 0;
  return Math.max(0, Math.min(track.sentences.length - 1, Math.floor(index)));
}

export const usePlayer = create<PlayerState>((set, get) => ({
  track: null,
  playing: false,
  rate: loadRate(),
  volume: loadVolume(),
  muted: loadMuted(),
  currentTime: 0,
  duration: 0,
  seekTarget: null,
  seekRevision: 0,
  queue: loadQueue(),
  sleepTimer: null,
  sentenceIndex: 0,
  ttsRevision: 0,
  voiceUri: loadVoiceUri(),
  autoScroll: loadAutoScroll(),
  captionsEnabled: loadCaptionsEnabled(),
  transcriptCache: {},

  play: (track) => {
    const cur = get().track;
    if (track.kind === "audio") {
      if (cur && cur.kind === "audio" && cur.src === track.src) {
        set((s) => ({ playing: !s.playing }));
      } else {
        set((s) => ({
          track,
          playing: true,
          currentTime: 0,
          duration: track.durationSecs ?? 0,
          seekTarget: null,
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
      cur.briefingId === track.briefingId &&
      cur.bodyVersion === track.bodyVersion
    ) {
      set((s) => ({ playing: !s.playing }));
    } else {
      set((s) => ({
        track,
        playing: true,
        currentTime: 0,
        duration: 0,
        seekTarget: null,
        sentenceIndex: 0,
        ttsRevision: s.ttsRevision + 1,
      }));
    }
  },
  playAndSeek: (track, seconds) => {
    const target = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    const cur = get().track;
    if (cur && cur.kind === "audio" && cur.src === track.src) {
      set((s) => ({
        playing: true,
        currentTime: target,
        seekTarget: target,
        seekRevision: s.seekRevision + 1,
      }));
    } else {
      set((s) => ({
        track,
        playing: true,
        currentTime: target,
        duration: track.durationSecs ?? 0,
        seekTarget: target,
        seekRevision: s.seekRevision + 1,
        sentenceIndex: 0,
        ttsRevision: s.ttsRevision + 1,
      }));
    }
  },
  setPlaying: (playing) => set({ playing }),
  toggle: () => set((s) => ({ playing: s.track ? !s.playing : false })),
  setRate: (rate) => {
    const clamped = Number.isFinite(rate)
      ? Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, rate))
      : DEFAULT_RATE;
    const next = normalizeRate(clamped) ?? DEFAULT_RATE;
    localStorage.setItem(RATE_KEY, String(next));
    set({ rate: next });
  },
  setVolume: (v) => {
    const clamped = Number.isFinite(v)
      ? Math.min(1, Math.max(0, v))
      : DEFAULT_VOLUME;
    const next = normalizeVolume(clamped) ?? DEFAULT_VOLUME;
    if (next > 0) {
      lastNonZeroVolume = next;
    }
    const nextMuted = next === 0 ? get().muted : false;
    localStorage.setItem(VOLUME_KEY, String(next));
    localStorage.setItem(MUTED_KEY, String(nextMuted));
    set({ volume: next, muted: nextMuted });
  },
  setMuted: (m) => {
    const nextMuted = Boolean(m);
    const curVol = get().volume;
    if (!nextMuted && curVol <= 0) {
      const restored =
        lastNonZeroVolume >= 0.5 ? lastNonZeroVolume : FALLBACK_UNMUTE_VOLUME;
      localStorage.setItem(VOLUME_KEY, String(restored));
      localStorage.setItem(MUTED_KEY, "false");
      set({ muted: false, volume: restored });
      return;
    }
    if (nextMuted && curVol > 0) {
      lastNonZeroVolume = curVol;
    }
    localStorage.setItem(MUTED_KEY, String(nextMuted));
    set({ muted: nextMuted });
  },
  toggleMuted: () => {
    get().setMuted(!get().muted);
  },
  setCurrentTime: (currentTime) =>
    set({
      currentTime:
        Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0,
    }),
  setDuration: (duration) =>
    set({
      duration: Number.isFinite(duration) && duration >= 0 ? duration : 0,
    }),
  seekTo: (seconds) => {
    if (!Number.isFinite(seconds)) return;
    const target = Math.max(0, seconds);
    set((s) => ({
      currentTime: target,
      seekTarget: target,
      seekRevision: s.seekRevision + 1,
    }));
  },
  clearSeekTarget: () => set({ seekTarget: null }),
  savePosition: (articleId, seconds, duration, options) => {
    if (!Number.isFinite(seconds)) return;
    const key = String(articleId);
    const now = Date.now();
    const map = loadPositions();
    const nearEnd =
      duration !== undefined &&
      Number.isFinite(duration) &&
      duration > 0 &&
      seconds >= duration - NEAR_END_CLEAR_SECS;
    if (seconds < 1 || nearEnd) {
      if (key in map) {
        delete map[key];
        writePositions(map);
      }
      pushPositionToBackend(articleId, seconds, duration, now, true);
      return;
    }
    const floored = Math.floor(seconds);
    delete map[key];
    map[key] = { positionSecs: floored, updatedAt: now };
    writePositions(map);
    pushPositionToBackend(
      articleId,
      floored,
      duration,
      now,
      Boolean(options?.immediate),
    );
  },
  getSavedPosition: (articleId) => {
    const map = loadPositions();
    const entry = map[String(articleId)];
    return entry &&
      typeof entry.positionSecs === "number" &&
      Number.isFinite(entry.positionSecs) &&
      entry.positionSecs > 0
      ? entry.positionSecs
      : null;
  },
  syncSavedPosition: async (articleId) => {
    const key = String(articleId);
    const map = loadPositions();
    const local = map[key] ?? null;
    let getFn: typeof api.getPlaybackPosition | undefined;
    try {
      getFn = api.getPlaybackPosition;
    } catch {
      return local && local.positionSecs > 0 ? local.positionSecs : null;
    }
    if (typeof getFn !== "function") {
      return local && local.positionSecs > 0 ? local.positionSecs : null;
    }
    try {
      const remote = await getFn(articleId);
      if (
        remote &&
        Number.isFinite(remote.positionSecs) &&
        remote.positionSecs > 0
      ) {
        const remotePos = Math.floor(remote.positionSecs);
        const remoteTs = Number.isFinite(remote.updatedAt)
          ? remote.updatedAt
          : 0;
        if (!local || remoteTs >= local.updatedAt) {
          const latestMap = loadPositions();
          delete latestMap[key];
          latestMap[key] = { positionSecs: remotePos, updatedAt: remoteTs };
          writePositions(latestMap);
          return remotePos;
        }
        // Local is strictly newer — push it up to SQLite.
        pushPositionToBackend(
          articleId,
          local.positionSecs,
          undefined,
          local.updatedAt,
          true,
        );
        return local.positionSecs;
      }
      if (local && local.positionSecs > 0) {
        // Server has no record; push local cache to SQLite so mobile can resume.
        pushPositionToBackend(
          articleId,
          local.positionSecs,
          undefined,
          local.updatedAt || Date.now(),
          true,
        );
        return local.positionSecs;
      }
      return null;
    } catch {
      return local && local.positionSecs > 0 ? local.positionSecs : null;
    }
  },
  clearSavedPosition: (articleId) => {
    const key = String(articleId);
    const map = loadPositions();
    if (key in map) {
      delete map[key];
      writePositions(map);
    }
    pushPositionToBackend(articleId, 0, undefined, Date.now(), true);
  },
  enqueue: (track) =>
    set((s) => {
      const filtered = s.queue.filter((q) => q.articleId !== track.articleId);
      const next = [...filtered, track];
      writeQueue(next);
      return { queue: next };
    }),
  enqueueNext: (track) =>
    set((s) => {
      const filtered = s.queue.filter((q) => q.articleId !== track.articleId);
      const next = [track, ...filtered];
      writeQueue(next);
      return { queue: next };
    }),
  removeFromQueue: (articleId) =>
    set((s) => {
      const next = s.queue.filter((q) => q.articleId !== articleId);
      writeQueue(next);
      return { queue: next };
    }),
  moveQueueItem: (fromIndex, toIndex) =>
    set((s) => {
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= s.queue.length ||
        toIndex >= s.queue.length ||
        fromIndex === toIndex
      ) {
        return s;
      }
      const next = [...s.queue];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      writeQueue(next);
      return { queue: next };
    }),
  clearQueue: () => {
    writeQueue([]);
    set({ queue: [] });
  },
  playNextFromQueue: () => {
    const curQueue = get().queue;
    if (curQueue.length === 0) return false;
    const [nextTrack, ...rest] = curQueue;
    writeQueue(rest);
    set((s) => ({
      track: nextTrack,
      playing: true,
      currentTime: 0,
      duration: nextTrack.durationSecs ?? 0,
      seekTarget: null,
      queue: rest,
      sentenceIndex: 0,
      ttsRevision: s.ttsRevision + 1,
    }));
    return true;
  },
  setSleepTimerMinutes: (minutes) => {
    if (!Number.isFinite(minutes) || minutes <= 0) {
      set({ sleepTimer: null });
      return;
    }
    set({
      sleepTimer: {
        mode: "countdown",
        endsAt: Date.now() + Math.round(minutes * 60_000),
      },
    });
  },
  setSleepTimerEndOfEpisode: () =>
    set({ sleepTimer: { mode: "end_of_episode" } }),
  clearSleepTimer: () => set({ sleepTimer: null }),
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
  setCaptionsEnabled: (enabled) => {
    const next = Boolean(enabled);
    try {
      localStorage.setItem(CAPTIONS_ENABLED_KEY, String(next));
    } catch {
      // Ignore storage quota errors.
    }
    set({ captionsEnabled: next });
  },
  toggleCaptions: () => {
    get().setCaptionsEnabled(!get().captionsEnabled);
  },
  loadPodcastTranscript: async (articleId) => {
    const existing = get().transcriptCache[articleId];
    if (
      existing &&
      (existing.status === "ready" ||
        existing.status === "empty" ||
        existing.status === "loading")
    ) {
      return;
    }

    let fetchFn: typeof api.fetchPodcastTranscript | undefined;
    try {
      fetchFn = api.fetchPodcastTranscript;
    } catch {
      return;
    }
    if (typeof fetchFn !== "function") {
      set((s) => ({
        transcriptCache: {
          ...s.transcriptCache,
          [articleId]: { status: "empty", cues: [] },
        },
      }));
      return;
    }

    const reqSeq = ++transcriptRequestSeq;
    set((s) => ({
      transcriptCache: {
        ...s.transcriptCache,
        [articleId]: { status: "loading", cues: [] },
      },
    }));

    const isStale = () => {
      const curTrack = get().track;
      return (
        transcriptRequestSeq !== reqSeq ||
        curTrack?.kind !== "audio" ||
        curTrack.articleId !== articleId
      );
    };

    try {
      const result = await fetchFn(articleId);
      if (isStale()) {
        // Clear dangling loading state so returning to this episode later can retry.
        set((s) => {
          if (s.transcriptCache[articleId]?.status !== "loading") return s;
          const next = { ...s.transcriptCache };
          delete next[articleId];
          return { transcriptCache: next };
        });
        return;
      }
      const cues = Array.isArray(result?.cues) ? result.cues : [];
      set((s) => ({
        transcriptCache: {
          ...s.transcriptCache,
          [articleId]: {
            status: cues.length > 0 ? "ready" : "empty",
            cues,
          },
        },
      }));
    } catch {
      if (isStale()) {
        set((s) => {
          if (s.transcriptCache[articleId]?.status !== "loading") return s;
          const next = { ...s.transcriptCache };
          delete next[articleId];
          return { transcriptCache: next };
        });
        return;
      }
      set((s) => ({
        transcriptCache: {
          ...s.transcriptCache,
          [articleId]: { status: "error", cues: [] },
        },
      }));
    }
  },
  clearTranscriptCache: () => {
    transcriptRequestSeq += 1;
    set({ transcriptCache: {} });
  },
  setTrackChapters: (articleId, chapters) =>
    set((s) => {
      if (s.track?.kind !== "audio" || s.track.articleId !== articleId) {
        return s;
      }
      return { track: { ...s.track, chapters } };
    }),
  close: () =>
    set((s) => ({
      track: null,
      playing: false,
      currentTime: 0,
      duration: 0,
      seekTarget: null,
      sleepTimer: null,
      sentenceIndex: 0,
      ttsRevision: s.ttsRevision + 1,
    })),
}));

// ── Reading session instrumentation for Audio / TTS playback ──
// Tracks foreground/background playback duration for podcast audio and TTS
// sessions linked to an articleId, and publishes active playback state so
// Reader's foreground text tracker avoids double-counting during Listen-and-Read.
interface ActiveAudioSession {
  articleId: number;
  mediaKind: "audio" | "tts";
  startedAtMs: number;
}

const AUDIO_FLUSH_INTERVAL_MS = 30_000;
/** Cap per-tick wall-clock delta so system sleep/wake cannot inflate hours. */
export const MAX_AUDIO_TICK_MS = 2 * AUDIO_FLUSH_INTERVAL_MS;
let activeAudioSession: ActiveAudioSession | null = null;
let audioFlushTimer: ReturnType<typeof setInterval> | null = null;

function flushActiveAudioSession(nowMs = Date.now()): void {
  if (!activeAudioSession) return;
  const { articleId, mediaKind, startedAtMs } = activeAudioSession;
  const rawElapsedMs = Math.max(0, nowMs - startedAtMs);
  const cappedElapsedMs = Math.min(rawElapsedMs, MAX_AUDIO_TICK_MS);
  const elapsedSecs = Math.floor(cappedElapsedMs / 1000);
  if (elapsedSecs > 0) {
    flushReadingSession(
      articleId,
      mediaKind,
      elapsedSecs,
      new Date(startedAtMs),
    );
    activeAudioSession = {
      articleId,
      mediaKind,
      startedAtMs: nowMs,
    };
  }
}

function stopAudioFlushTimer(): void {
  if (audioFlushTimer !== null) {
    clearInterval(audioFlushTimer);
    audioFlushTimer = null;
  }
}

function startAudioFlushTimer(): void {
  if (audioFlushTimer !== null || typeof setInterval !== "function") return;
  audioFlushTimer = setInterval(() => {
    flushActiveAudioSession();
  }, AUDIO_FLUSH_INTERVAL_MS);
}

function syncAudioSessionFromPlayerState(state: PlayerState): void {
  const articleId =
    state.track?.kind === "audio"
      ? state.track.articleId
      : state.track?.kind === "tts"
        ? (state.track.articleId ?? null)
        : null;
  const mediaKind: "audio" | "tts" | null =
    state.track?.kind === "audio"
      ? "audio"
      : state.track?.kind === "tts"
        ? "tts"
        : null;
  const isPlayingArticle =
    state.playing && articleId != null && mediaKind != null;

  setActiveAudioPlayback(isPlayingArticle ? articleId : null, isPlayingArticle);

  if (isReadingAnalyticsTrackingPaused()) {
    if (activeAudioSession) {
      activeAudioSession = null;
      stopAudioFlushTimer();
    }
    return;
  }

  const sameSession =
    isPlayingArticle &&
    activeAudioSession !== null &&
    activeAudioSession.articleId === articleId &&
    activeAudioSession.mediaKind === mediaKind;

  if (sameSession) return;

  // Flush any prior active session before transitioning.
  if (activeAudioSession) {
    flushActiveAudioSession();
    activeAudioSession = null;
    stopAudioFlushTimer();
  }

  if (isPlayingArticle && articleId != null && mediaKind != null) {
    activeAudioSession = {
      articleId,
      mediaKind,
      startedAtMs: Date.now(),
    };
    startAudioFlushTimer();
  }
}

usePlayer.subscribe((state) => {
  syncAudioSessionFromPlayerState(state);
});

subscribeTrackingPaused((paused) => {
  if (paused) {
    if (activeAudioSession) {
      flushActiveAudioSession();
      activeAudioSession = null;
      stopAudioFlushTimer();
    }
  } else {
    syncAudioSessionFromPlayerState(usePlayer.getState());
  }
});
