import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useMenuKeyboard } from "../hooks/useMenuKeyboard";
import { useOverlaySurface } from "../hooks/useOverlaySurface";
import { useSpeechVoices } from "../hooks/useSpeechVoices";
import { decodeBase64ToBlobUrl } from "../lib/base64";
import { errorText } from "../lib/errors";
import { getPlayerCaptionCopy } from "../lib/playerCaptionI18n";
import { getPlayerControlsCopy } from "../lib/playerControlsI18n";
import { formatTimestamp, resolvePodcastChapters } from "../lib/podcast";
import {
  dispatchOpenSettings,
  requestSettingsScrollTarget,
} from "../lib/settingsNav";
import { cancelSpeech, resolveVoice } from "../lib/tts";
import {
  type AudioTrack,
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  PLAYBACK_RATE_STEP,
  PLAYBACK_RATES,
  usePlayer,
} from "../player";
import { useUi } from "../store";
import Icon from "./Icon";
import "./PlayerBarControls.css";
import PlayerCaptionStrip from "./PlayerCaptionStrip";

/** m:ss for a seconds value, or h:mm:ss past an hour (podcasts run long);
 *  "–:––" while the duration is unknown. */
function clock(s: number): string {
  if (!Number.isFinite(s) || s < 0) return "–:––";
  const total = Math.floor(s);
  const sec = (total % 60).toString().padStart(2, "0");
  const min = Math.floor(total / 60) % 60;
  const hr = Math.floor(total / 3600);
  return hr > 0
    ? `${hr}:${min.toString().padStart(2, "0")}:${sec}`
    : `${min}:${sec}`;
}

const SLEEP_PRESETS_MIN = [15, 30, 45, 60] as const;
const SAVE_THROTTLE_MS = 5000;

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Persistent audio & read-aloud mini-player. Mounted once at the app shell, it
 * keeps a podcast episode or TTS article session playing while the user browses
 * other articles. Renders nothing until a track is loaded.
 */
export default function PlayerBar() {
  const { t, i18n } = useTranslation();
  const ctrlCopy = getPlayerControlsCopy(i18n.language);
  const captionCopy = getPlayerCaptionCopy(i18n.language);
  const track = usePlayer((s) => s.track);
  const playing = usePlayer((s) => s.playing);
  const rate = usePlayer((s) => s.rate);
  const volume = usePlayer((s) => s.volume);
  const muted = usePlayer((s) => s.muted);
  const captionsEnabled = usePlayer((s) => s.captionsEnabled);
  const transcriptCache = usePlayer((s) => s.transcriptCache);
  const seekTarget = usePlayer((s) => s.seekTarget);
  const seekRevision = usePlayer((s) => s.seekRevision);
  const queue = usePlayer((s) => s.queue);
  const sleepTimer = usePlayer((s) => s.sleepTimer);
  const sentenceIndex = usePlayer((s) => s.sentenceIndex);
  const ttsRevision = usePlayer((s) => s.ttsRevision);
  const voiceUri = usePlayer((s) => s.voiceUri);
  const play = usePlayer((s) => s.play);
  const setPlaying = usePlayer((s) => s.setPlaying);
  const toggle = usePlayer((s) => s.toggle);
  const setRate = usePlayer((s) => s.setRate);
  const setVolume = usePlayer((s) => s.setVolume);
  const toggleMuted = usePlayer((s) => s.toggleMuted);
  const setCurrentTime = usePlayer((s) => s.setCurrentTime);
  const setStoreDuration = usePlayer((s) => s.setDuration);
  const seekTo = usePlayer((s) => s.seekTo);
  const clearSeekTarget = usePlayer((s) => s.clearSeekTarget);
  const toggleCaptions = usePlayer((s) => s.toggleCaptions);
  const loadPodcastTranscript = usePlayer((s) => s.loadPodcastTranscript);
  const savePosition = usePlayer((s) => s.savePosition);
  const getSavedPosition = usePlayer((s) => s.getSavedPosition);
  const syncSavedPosition = usePlayer((s) => s.syncSavedPosition);
  const clearSavedPosition = usePlayer((s) => s.clearSavedPosition);
  const removeFromQueue = usePlayer((s) => s.removeFromQueue);
  const moveQueueItem = usePlayer((s) => s.moveQueueItem);
  const clearQueue = usePlayer((s) => s.clearQueue);
  const playNextFromQueue = usePlayer((s) => s.playNextFromQueue);
  const setSleepTimerMinutes = usePlayer((s) => s.setSleepTimerMinutes);
  const setSleepTimerEndOfEpisode = usePlayer(
    (s) => s.setSleepTimerEndOfEpisode,
  );
  const clearSleepTimer = usePlayer((s) => s.clearSleepTimer);
  const setSentenceIndex = usePlayer((s) => s.setSentenceIndex);
  const stepSentence = usePlayer((s) => s.stepSentence);
  const jumpToSentence = usePlayer((s) => s.jumpToSentence);
  const setVoiceUri = usePlayer((s) => s.setVoiceUri);
  const close = usePlayer((s) => s.close);

  const audioRef = useRef<HTMLAudioElement>(null);
  const cloudAudioRef = useRef<HTMLAudioElement>(null);
  const cloudBlobUrlRef = useRef<string | null>(null);
  const cloudPrefetchRef = useRef<{
    sessionKey: string;
    index: number;
    promise: Promise<api.SynthesizedTtsAudio>;
  } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [failed, setFailed] = useState(false);
  const [openMenu, setOpenMenu] = useState<
    "queue" | "sleep" | "chapters" | "speed" | null
  >(null);
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(
    null,
  );

  // True between starting a new src `load()` and its metadata arriving. The
  // element fires a spurious `pause` while it resets for the new src; that
  // pause must not be mirrored into the store (it would cancel the new track).
  const loadingRef = useRef(false);
  const lastSavedAtRef = useRef(0);
  const activeArticleIdRef = useRef<number | null>(null);
  const endedArticleIdRef = useRef<number | null>(null);
  // Track local-vs-remote audio source resolution and bounded one-shot fallback.
  const sourceReadyRef = useRef(false);
  const [sourceReadyRev, setSourceReadyRev] = useState(0);
  const activeSourceKindRef = useRef<"local" | "remote" | null>(null);
  const remoteFallbackUsedRef = useRef(false);
  const fallbackResumeTimeRef = useRef<number | null>(null);

  // Web Speech & Cloud TTS state.
  const {
    supported: ttsSupported,
    voices,
    ready: voicesReady,
    refresh: refreshVoices,
  } = useSpeechVoices();
  const [ttsEngine, setTtsEngine] = useState<"cloud" | "os" | null>(() =>
    isTauriRuntime() ? null : "os",
  );
  const [ttsError, setTtsError] = useState<string | null>(null);
  const [cloudSynthesizing, setCloudSynthesizing] = useState(false);
  const cloudSynthActiveRef = useRef(false);
  const speakTokenRef = useRef(0);
  const ttsEndedRef = useRef(false);

  const stopCloudTts = useCallback(() => {
    const el = cloudAudioRef.current;
    if (el && (el.hasAttribute("src") || el.src)) {
      el.pause();
      el.removeAttribute("src");
      el.load();
    }
    if (cloudBlobUrlRef.current) {
      URL.revokeObjectURL(cloudBlobUrlRef.current);
      cloudBlobUrlRef.current = null;
    }
  }, []);

  const refreshTtsEngine = useCallback(() => {
    if (!isTauriRuntime()) {
      setTtsEngine("os");
      return;
    }
    let getStatus: (() => Promise<api.TtsEngineStatus>) | undefined;
    try {
      if (typeof api.getTtsEngineStatus === "function") {
        getStatus = api.getTtsEngineStatus;
      }
    } catch {
      // Partial test mocks may omit getTtsEngineStatus.
    }
    if (!getStatus) {
      setTtsEngine("os");
      return;
    }
    void Promise.resolve(getStatus())
      .then((status) => {
        const resolved = status as
          | (api.TtsEngineStatus & {
              useLocal?: boolean;
              missingLocalAssets?: boolean;
            })
          | undefined;
        setTtsEngine(
          resolved?.useCloud ||
            resolved?.missingCloudKey ||
            resolved?.useLocal ||
            resolved?.missingLocalAssets
            ? "cloud"
            : "os",
        );
      })
      .catch(() => {
        setTtsEngine("os");
      });
  }, []);

  const isAudio = track?.kind === "audio";
  const isTts = track?.kind === "tts";
  const audioSrc = isAudio ? track.src : null;
  const audioArticleId = isAudio ? track.articleId : null;

  const persistCurrentPosition = useCallback(
    (articleId: number | null, immediate = true) => {
      if (articleId === null) return;
      const el = audioRef.current;
      if (!el) return;
      const cur = el.currentTime;
      const dur = Number.isFinite(el.duration) ? el.duration : undefined;
      if (Number.isFinite(cur) && cur > 0) {
        savePosition(articleId, cur, dur, { immediate });
        lastSavedAtRef.current = Date.now();
      }
    },
    [savePosition],
  );

  const popoverRef = useRef<HTMLDivElement>(null);
  const menuListRef = useRef<HTMLElement>(null);
  const chaptersHeadId = useId();
  const sleepHeadId = useId();
  const [selectedSleepMinutes, setSelectedSleepMinutes] = useState<
    number | null
  >(null);

  const onPopoverMenuKeyDown = useMenuKeyboard(
    menuListRef,
    openMenu === "chapters" || openMenu === "sleep",
    { preserveSelection: true },
  );

  // Close popovers on outside click or Escape, trap focus, and restore trigger focus.
  useOverlaySurface({
    ref: popoverRef,
    open: openMenu !== null,
    onClose: () => setOpenMenu(null),
    ignoreRef: barRef,
    dismissOnOutsideClick: true,
    deferOutside: false,
    trapKey: openMenu,
  });

  // Cancel any active speechSynthesis/cloud audio and persist podcast position on unload/unmount.
  useEffect(() => {
    const onUnload = () => {
      persistCurrentPosition(activeArticleIdRef.current);
      cancelSpeech();
      stopCloudTts();
      cloudPrefetchRef.current = null;
    };
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("pagehide", onUnload);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("pagehide", onUnload);
      persistCurrentPosition(activeArticleIdRef.current);
      cancelSpeech();
      stopCloudTts();
      cloudPrefetchRef.current = null;
    };
  }, [persistCurrentPosition, stopCloudTts]);

  // Keep TTS engine status in sync with Speech Engine settings.
  useEffect(() => {
    refreshTtsEngine();
    const onConfigChanged = () => {
      cloudPrefetchRef.current = null;
      setTtsError(null);
      if (cloudSynthActiveRef.current) {
        cloudSynthActiveRef.current = false;
        speakTokenRef.current += 1;
        stopCloudTts();
        setCloudSynthesizing(false);
        setPlaying(false);
      } else {
        setCloudSynthesizing(false);
      }
      refreshTtsEngine();
    };
    window.addEventListener("papr:tts-config-changed", onConfigChanged);
    return () => {
      window.removeEventListener("papr:tts-config-changed", onConfigChanged);
    };
  }, [refreshTtsEngine, stopCloudTts, setPlaying]);

  // Load a new src and reset the timeline when an audio track changes, or
  // stop the <audio> element cleanly when switching to TTS / closing.
  // biome-ignore lint/correctness/useExhaustiveDependencies: audioSrc and audioArticleId intentionally drive src reloads
  useEffect(() => {
    const el = audioRef.current;
    // Save outgoing episode's progress before replacing src, unless it just ended.
    if (
      activeArticleIdRef.current !== null &&
      activeArticleIdRef.current !== audioArticleId &&
      activeArticleIdRef.current !== endedArticleIdRef.current
    ) {
      persistCurrentPosition(activeArticleIdRef.current);
    }
    endedArticleIdRef.current = null;
    activeArticleIdRef.current = audioArticleId;
    lastSavedAtRef.current = 0;
    sourceReadyRef.current = false;
    activeSourceKindRef.current = null;
    remoteFallbackUsedRef.current = false;
    fallbackResumeTimeRef.current = null;

    if (!el) return;
    if (!audioSrc) {
      loadingRef.current = true;
      el.pause();
      el.removeAttribute("src");
      setTime(0);
      setDuration(0);
      setCurrentTime(0);
      setStoreDuration(0);
      setFailed(false);
      return;
    }
    loadingRef.current = true;
    const initialTime = usePlayer.getState().seekTarget ?? 0;
    const initialDur =
      track?.kind === "audio" && track.durationSecs ? track.durationSecs : 0;
    setTime(initialTime);
    setDuration(initialDur);
    setCurrentTime(initialTime);
    setStoreDuration(initialDur);
    setFailed(false);

    let cancelled = false;
    let getAudioUrl: ((id: number) => Promise<string | null>) | undefined;
    try {
      if (typeof api.getPodcastAudioUrl === "function") {
        getAudioUrl = api.getPodcastAudioUrl;
      }
    } catch {
      // Partial test mocks may omit getPodcastAudioUrl.
    }

    const assignSource = (
      resolvedUrl: string,
      kind: "local" | "remote",
      notifyEffect: boolean,
    ) => {
      activeSourceKindRef.current = kind;
      sourceReadyRef.current = true;
      loadingRef.current = true;
      el.src = resolvedUrl;
      el.load();
      const playerState = usePlayer.getState();
      el.defaultPlaybackRate = playerState.rate;
      el.playbackRate = playerState.rate;
      el.volume = playerState.volume;
      el.muted = playerState.muted;
      if (notifyEffect) {
        setSourceReadyRev((r) => r + 1);
      }
    };

    if (audioArticleId !== null && getAudioUrl) {
      el.pause();
      void Promise.resolve(getAudioUrl(audioArticleId))
        .then((localUrl) => {
          if (cancelled) return;
          const cur = usePlayer.getState().track;
          if (
            !cur ||
            cur.kind !== "audio" ||
            cur.articleId !== audioArticleId ||
            cur.src !== audioSrc
          ) {
            return;
          }
          if (localUrl) {
            assignSource(localUrl, "local", true);
          } else {
            assignSource(audioSrc, "remote", true);
          }
        })
        .catch(() => {
          if (cancelled) return;
          const cur = usePlayer.getState().track;
          if (
            !cur ||
            cur.kind !== "audio" ||
            cur.articleId !== audioArticleId ||
            cur.src !== audioSrc
          ) {
            return;
          }
          assignSource(audioSrc, "remote", true);
        });
    } else {
      assignSource(audioSrc, "remote", false);
    }

    if (audioArticleId !== null && usePlayer.getState().seekTarget === null) {
      const targetId = audioArticleId;
      void syncSavedPosition(targetId).then((synced) => {
        if (cancelled || synced === null || synced <= 0) return;
        const curState = usePlayer.getState();
        if (
          curState.track?.kind !== "audio" ||
          curState.track.articleId !== targetId ||
          curState.seekTarget !== null
        ) {
          return;
        }
        const audioEl = audioRef.current;
        if (!audioEl || audioEl.readyState < 1) return;
        const dur = audioEl.duration;
        if (Number.isFinite(dur) && dur > 0 && synced >= dur - 15) return;
        if (Math.abs(audioEl.currentTime - synced) > 1.5) {
          audioEl.currentTime = synced;
          setTime(synced);
          setCurrentTime(synced);
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [audioSrc, audioArticleId]);

  // Apply external seek requests (e.g. clicking a transcript cue or chapter).
  // biome-ignore lint/correctness/useExhaustiveDependencies: seekRevision triggers re-application even for repeated identical targets
  useEffect(() => {
    if (!isAudio || seekTarget === null) return;
    const el = audioRef.current;
    if (!el) return;
    if (el.readyState >= 1) {
      const clamped =
        Number.isFinite(el.duration) && el.duration > 0
          ? Math.min(el.duration, Math.max(0, seekTarget))
          : Math.max(0, seekTarget);
      el.currentTime = clamped;
      setTime(clamped);
      setCurrentTime(clamped);
      clearSeekTarget();
    }
  }, [isAudio, seekTarget, seekRevision, setCurrentTime, clearSeekTarget]);

  // Reflect play/pause intent onto the <audio> element for podcast tracks.
  // Wait until local-vs-remote source resolution assigns `el.src`.
  // biome-ignore lint/correctness/useExhaustiveDependencies: sourceReadyRev re-runs play intent once async source resolution or remote fallback completes
  useEffect(() => {
    const el = audioRef.current;
    if (!el || !audioSrc || !sourceReadyRef.current) return;
    if (playing) {
      if (failed) {
        setFailed(false);
        loadingRef.current = true;
        el.load();
      }
      el.play().catch(() => setPlaying(false));
    } else {
      el.pause();
    }
  }, [playing, audioSrc, setPlaying, failed, sourceReadyRev]);

  // Keep the element's speed in sync with the store.
  // biome-ignore lint/correctness/useExhaustiveDependencies: audioSrc re-applies playbackRate whenever a new audio src loads
  useEffect(() => {
    const el = audioRef.current;
    if (el) {
      el.defaultPlaybackRate = rate;
      el.playbackRate = rate;
    }
    const cloudEl = cloudAudioRef.current;
    if (cloudEl) {
      cloudEl.defaultPlaybackRate = rate;
      cloudEl.playbackRate = rate;
    }
  }, [rate, audioSrc]);

  // Keep podcast and Cloud TTS <audio> elements' volume & muted state in sync.
  // biome-ignore lint/correctness/useExhaustiveDependencies: audioSrc re-applies volume/muted whenever a new audio src loads
  useEffect(() => {
    const el = audioRef.current;
    if (el) {
      el.volume = volume;
      el.muted = muted;
    }
    const cloudEl = cloudAudioRef.current;
    if (cloudEl) {
      cloudEl.volume = volume;
      cloudEl.muted = muted;
    }
  }, [volume, muted, audioSrc]);

  // Debounce volume changes during active OS Web Speech slider drags (~150ms)
  // while applying mute toggles and non-speaking updates immediately.
  const [ttsVolume, setTtsVolume] = useState(() => (muted ? 0 : volume));
  const ttsVolumeTimerRef = useRef<number | null>(null);
  const prevMutedRef = useRef(muted);
  useEffect(() => {
    if (ttsVolumeTimerRef.current !== null) {
      window.clearTimeout(ttsVolumeTimerRef.current);
      ttsVolumeTimerRef.current = null;
    }
    const next = muted ? 0 : volume;
    if (
      prevMutedRef.current !== muted ||
      !(isTts && ttsEngine === "os" && playing)
    ) {
      prevMutedRef.current = muted;
      setTtsVolume(next);
      return;
    }
    ttsVolumeTimerRef.current = window.setTimeout(() => {
      ttsVolumeTimerRef.current = null;
      setTtsVolume(next);
    }, 150);
    return () => {
      if (ttsVolumeTimerRef.current !== null) {
        window.clearTimeout(ttsVolumeTimerRef.current);
        ttsVolumeTimerRef.current = null;
      }
    };
  }, [volume, muted, isTts, ttsEngine, playing]);

  const flushTtsVolume = useCallback(() => {
    if (ttsVolumeTimerRef.current !== null) {
      window.clearTimeout(ttsVolumeTimerRef.current);
      ttsVolumeTimerRef.current = null;
    }
    const state = usePlayer.getState();
    setTtsVolume(state.muted ? 0 : state.volume);
  }, []);

  // Debounce speed slider drags during active OS Web Speech (~150ms) while
  // applying preset, reset, stepper, and non-speaking rate updates immediately.
  const [ttsRate, setTtsRate] = useState(() => rate);
  const ttsRateTimerRef = useRef<number | null>(null);
  const immediateRateRef = useRef(false);
  useEffect(() => {
    if (ttsRateTimerRef.current !== null) {
      window.clearTimeout(ttsRateTimerRef.current);
      ttsRateTimerRef.current = null;
    }
    if (immediateRateRef.current || !(isTts && ttsEngine === "os" && playing)) {
      immediateRateRef.current = false;
      setTtsRate(rate);
      return;
    }
    ttsRateTimerRef.current = window.setTimeout(() => {
      ttsRateTimerRef.current = null;
      setTtsRate(rate);
    }, 150);
    return () => {
      if (ttsRateTimerRef.current !== null) {
        window.clearTimeout(ttsRateTimerRef.current);
        ttsRateTimerRef.current = null;
      }
    };
  }, [rate, isTts, ttsEngine, playing]);

  const flushTtsRate = useCallback(() => {
    if (ttsRateTimerRef.current !== null) {
      window.clearTimeout(ttsRateTimerRef.current);
      ttsRateTimerRef.current = null;
    }
    immediateRateRef.current = false;
    setTtsRate(usePlayer.getState().rate);
  }, []);

  const setRateImmediate = useCallback(
    (nextRate: number) => {
      const prevRate = usePlayer.getState().rate;
      immediateRateRef.current = true;
      setRate(nextRate);
      const appliedRate = usePlayer.getState().rate;
      if (ttsRateTimerRef.current !== null) {
        window.clearTimeout(ttsRateTimerRef.current);
        ttsRateTimerRef.current = null;
      }
      setTtsRate(appliedRate);
      // Clicking the already-active preset does not change `rate`, so no
      // effect run consumes the flag; avoid arming the next slider drag.
      if (appliedRate === prevRate) {
        immediateRateRef.current = false;
      }
    },
    [setRate],
  );

  // Sleep timer countdown ticker.
  useEffect(() => {
    if (!sleepTimer || sleepTimer.mode !== "countdown") {
      setSleepRemainingSec(null);
      return;
    }
    const tick = () => {
      const remMs = sleepTimer.endsAt - Date.now();
      if (remMs <= 0) {
        setSleepRemainingSec(null);
        setPlaying(false);
        clearSleepTimer();
        return;
      }
      setSleepRemainingSec(Math.ceil(remMs / 1000));
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [sleepTimer, setPlaying, clearSleepTimer]);

  // Media Session API integration for hardware keys & OS Now Playing widgets.
  useEffect(() => {
    const ms =
      typeof navigator !== "undefined" ? navigator.mediaSession : undefined;
    if (!ms || !isAudio || !track) return;

    if (typeof MediaMetadata !== "undefined") {
      try {
        ms.metadata = new MediaMetadata({
          title: track.title,
          artist: track.feedTitle,
          artwork: track.artwork ? [{ src: track.artwork }] : [],
        });
      } catch {
        // Ignore unsupported MediaMetadata environments.
      }
    }
    try {
      ms.playbackState = playing ? "playing" : "paused";
    } catch {
      // Ignore read-only playbackState in stubbed environments.
    }

    const bind = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler | null,
    ) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Action unsupported by this browser/webview.
      }
    };

    bind("play", () => setPlaying(true));
    bind("pause", () => setPlaying(false));
    bind("seekbackward", (details) => {
      const offset = details?.seekOffset ?? 15;
      const el = audioRef.current;
      if (el) {
        const next = Math.max(0, el.currentTime - offset);
        el.currentTime = next;
        setTime(next);
        setCurrentTime(next);
      }
    });
    bind("seekforward", (details) => {
      const offset = details?.seekOffset ?? 30;
      const el = audioRef.current;
      if (el) {
        const max =
          Number.isFinite(el.duration) && el.duration > 0
            ? el.duration
            : Number.POSITIVE_INFINITY;
        const next = Math.min(max, el.currentTime + offset);
        el.currentTime = next;
        setTime(next);
        setCurrentTime(next);
      }
    });
    bind("seekto", (details) => {
      if (details?.seekTime != null && Number.isFinite(details.seekTime)) {
        const el = audioRef.current;
        if (el) {
          const next = Math.max(0, details.seekTime);
          el.currentTime = next;
          setTime(next);
          setCurrentTime(next);
        }
      }
    });

    return () => {
      bind("play", null);
      bind("pause", null);
      bind("seekbackward", null);
      bind("seekforward", null);
      bind("seekto", null);
    };
  }, [isAudio, track, playing, setPlaying, setCurrentTime]);

  // Reset TTS error & ended flag whenever a new TTS session is loaded or closed.
  const ttsSessionKey = isTts
    ? `${track.briefingId != null ? `b:${track.briefingId}` : `a:${track.articleId ?? ""}`}:${track.bodyVersion}`
    : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: ttsSessionKey intentionally triggers reset on session change
  useEffect(() => {
    ttsEndedRef.current = false;
    setTtsError(null);
    setCloudSynthesizing(false);
    cloudPrefetchRef.current = null;
    if (isTts) {
      refreshTtsEngine();
    } else {
      speakTokenRef.current += 1;
      cancelSpeech();
      stopCloudTts();
    }
  }, [isTts, ttsSessionKey, refreshTtsEngine, stopCloudTts]);

  // Clear a "no voices" error once voices arrive without disturbing active speech.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ttsError retriggers recovery when a voice error is mapped while voices are already loaded
  useEffect(() => {
    if (ttsEngine === "cloud" || (voicesReady && voices.length > 0)) {
      setTtsError((prev) => (prev === t("player.ttsNoVoices") ? null : prev));
    }
  }, [ttsEngine, voices.length, voicesReady, t, ttsError]);

  // Drive Cloud TTS (OpenAI-compatible / Fish Audio) sentence by sentence when configured.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ttsRevision intentionally triggers re-speaking on explicit seeks/restarts
  useEffect(() => {
    if (!isTts || !track || ttsEngine !== "cloud") return;

    cancelSpeech();

    if (!playing) {
      speakTokenRef.current += 1;
      stopCloudTts();
      cloudSynthActiveRef.current = false;
      setCloudSynthesizing(false);
      cloudPrefetchRef.current = null;
      return;
    }

    const sentence = track.sentences[sentenceIndex];
    if (!sentence) {
      cloudSynthActiveRef.current = false;
      setCloudSynthesizing(false);
      setPlaying(false);
      return;
    }

    ttsEndedRef.current = false;
    setTtsError(null);
    cloudSynthActiveRef.current = true;
    setCloudSynthesizing(true);
    const token = ++speakTokenRef.current;
    stopCloudTts();

    const prefetched =
      cloudPrefetchRef.current &&
      cloudPrefetchRef.current.sessionKey === ttsSessionKey &&
      cloudPrefetchRef.current.index === sentenceIndex
        ? cloudPrefetchRef.current.promise
        : null;
    cloudPrefetchRef.current = null;

    const synthPromise = prefetched ?? api.synthesizeTtsSpeech(sentence);

    void Promise.resolve(synthPromise)
      .then(async (audio) => {
        if (speakTokenRef.current !== token) return;
        const el = cloudAudioRef.current;
        if (!el) {
          cloudSynthActiveRef.current = false;
          setCloudSynthesizing(false);
          return;
        }

        const blobUrl = decodeBase64ToBlobUrl(
          audio.audioBase64,
          audio.mimeType,
        );
        if (speakTokenRef.current !== token) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        cloudBlobUrlRef.current = blobUrl;
        el.src = blobUrl;
        const playerState = usePlayer.getState();
        el.defaultPlaybackRate = playerState.rate;
        el.playbackRate = playerState.rate;
        el.volume = playerState.volume;
        el.muted = playerState.muted;

        // Prefetch the next sentence in the background while the current one plays.
        const nextSentence = track.sentences[sentenceIndex + 1];
        if (nextSentence) {
          const nextPromise = api.synthesizeTtsSpeech(nextSentence);
          nextPromise.catch(() => {});
          cloudPrefetchRef.current = {
            sessionKey: ttsSessionKey,
            index: sentenceIndex + 1,
            promise: nextPromise,
          };
        }

        await el.play();
        if (speakTokenRef.current === token) {
          cloudSynthActiveRef.current = false;
          setCloudSynthesizing(false);
        }
      })
      .catch((err) => {
        if (speakTokenRef.current !== token) return;
        cloudSynthActiveRef.current = false;
        setCloudSynthesizing(false);
        stopCloudTts();
        cloudPrefetchRef.current = null;
        const msg = errorText(err);
        setTtsError(msg || t("player.ttsError"));
        setPlaying(false);
      });

    return () => {
      if (speakTokenRef.current === token) {
        speakTokenRef.current += 1;
        stopCloudTts();
        cloudSynthActiveRef.current = false;
        setCloudSynthesizing(false);
      }
    };
  }, [
    isTts,
    track,
    ttsEngine,
    playing,
    sentenceIndex,
    ttsRevision,
    ttsSessionKey,
    setPlaying,
    stopCloudTts,
    t,
  ]);

  // Drive window.speechSynthesis sentence by sentence when a TTS track uses OS speech.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ttsRevision intentionally triggers re-speaking on explicit seeks/restarts
  useEffect(() => {
    if (!isTts || !track || ttsEngine !== "os") return;

    stopCloudTts();
    setCloudSynthesizing(false);

    if (!ttsSupported) {
      setTtsError(t("player.ttsUnsupported"));
      if (playing) setPlaying(false);
      return;
    }

    if (voicesReady && voices.length === 0) {
      setTtsError(t("player.ttsNoVoices"));
      if (playing) setPlaying(false);
      return;
    }

    if (!playing) {
      speakTokenRef.current += 1;
      cancelSpeech();
      return;
    }

    if (!voicesReady) return;

    const sentence = track.sentences[sentenceIndex];
    if (!sentence) {
      setPlaying(false);
      return;
    }

    ttsEndedRef.current = false;
    setTtsError(null);
    const token = ++speakTokenRef.current;
    cancelSpeech();

    const utterance = new SpeechSynthesisUtterance(sentence);
    utterance.rate = ttsRate;
    utterance.volume = ttsVolume;
    const voice = resolveVoice(voices, voiceUri, track.lang);
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else if (track.lang) {
      utterance.lang = track.lang;
    }

    utterance.onend = () => {
      if (speakTokenRef.current !== token) return;
      const state = usePlayer.getState();
      if (
        !state.playing ||
        !state.track ||
        state.track.kind !== "tts" ||
        state.track.articleId !== track.articleId ||
        state.track.briefingId !== track.briefingId
      ) {
        return;
      }
      if (sentenceIndex + 1 < state.track.sentences.length) {
        setSentenceIndex(sentenceIndex + 1, false);
      } else {
        ttsEndedRef.current = true;
        setPlaying(false);
      }
    };

    utterance.onerror = (event) => {
      if (speakTokenRef.current !== token) return;
      const code = (event as SpeechSynthesisErrorEvent).error;
      if (code === "canceled" || code === "interrupted") return;
      setTtsError(
        (code === "voice-unavailable" || code === "synthesis-unavailable") &&
          voices.length === 0
          ? t("player.ttsNoVoices")
          : t("player.ttsError"),
      );
      setPlaying(false);
    };

    try {
      window.speechSynthesis.speak(utterance);
    } catch {
      setTtsError(t("player.ttsError"));
      setPlaying(false);
    }

    return () => {
      if (speakTokenRef.current === token) {
        speakTokenRef.current += 1;
        cancelSpeech();
      }
    };
  }, [
    isTts,
    track,
    ttsEngine,
    playing,
    sentenceIndex,
    ttsRevision,
    ttsRate,
    ttsVolume,
    voiceUri,
    voices,
    voicesReady,
    ttsSupported,
    setPlaying,
    setSentenceIndex,
    stopCloudTts,
    t,
  ]);

  useEffect(() => {
    if (audioArticleId === null || !captionsEnabled) return;
    void loadPodcastTranscript(audioArticleId);
  }, [audioArticleId, captionsEnabled, loadPodcastTranscript]);

  const handleJumpToCaptionCue = useCallback(
    (startSec: number) => {
      seekTo(startSec);
      setPlaying(true);
    },
    [seekTo, setPlaying],
  );

  if (!track) return null;

  const seekMax = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const seekable = seekMax > 0;

  const seek = (to: number) => {
    const el = audioRef.current;
    if (el && Number.isFinite(to)) {
      const clamped = Math.max(0, to);
      el.currentTime = clamped;
      setTime(clamped);
      setCurrentTime(clamped);
      if (audioArticleId !== null) {
        const dur = Number.isFinite(el.duration) ? el.duration : undefined;
        savePosition(audioArticleId, clamped, dur, { immediate: true });
      }
    }
  };
  const nudge = (delta: number) =>
    seek(
      Math.min(seekMax || Number.POSITIVE_INFINITY, Math.max(0, time + delta)),
    );
  const stepRate = (delta: number) => {
    setRateImmediate(rate + delta);
  };

  const totalSentences = isTts ? track.sentences.length : 0;
  const clampedSentence = isTts
    ? Math.min(sentenceIndex, Math.max(0, totalSentences - 1))
    : 0;
  const hasError = isAudio ? failed : ttsError != null;

  const handlePlayToggle = () => {
    if (isTts) {
      if (ttsError) {
        refreshTtsEngine();
        refreshVoices();
        setTtsError(null);
      }
      if (!playing && ttsEndedRef.current) {
        ttsEndedRef.current = false;
        jumpToSentence(0);
        return;
      }
    }
    toggle();
  };

  const handleClose = () => {
    persistCurrentPosition(activeArticleIdRef.current);
    speakTokenRef.current += 1;
    cancelSpeech();
    stopCloudTts();
    setCloudSynthesizing(false);
    cloudPrefetchRef.current = null;
    setOpenMenu(null);
    close();
  };

  const handlePlayQueued = (item: AudioTrack) => {
    removeFromQueue(item.articleId);
    play(item);
    setOpenMenu(null);
  };

  const isCloudLoading = isTts && cloudSynthesizing;
  const playLabel = hasError
    ? t("player.retry")
    : isCloudLoading
      ? t("player.ttsSynthesizing")
      : playing
        ? t("player.pause")
        : t("player.play");

  const sleepLabel =
    sleepTimer?.mode === "end_of_episode"
      ? t("player.sleepEndShort")
      : sleepRemainingSec !== null
        ? clock(sleepRemainingSec)
        : null;

  const activeChapter =
    isAudio && track.chapters && track.chapters.length > 0
      ? (track.chapters.find((ch, idx) => {
          const nextStart =
            idx + 1 < (track.chapters?.length ?? 0)
              ? (track.chapters?.[idx + 1]?.startSec ??
                Number.POSITIVE_INFINITY)
              : Number.POSITIVE_INFINITY;
          return time >= ch.startSec && time < nextStart;
        }) ?? null)
      : null;

  const transcriptEntry =
    audioArticleId !== null ? (transcriptCache[audioArticleId] ?? null) : null;
  const transcriptCues = transcriptEntry?.cues ?? [];
  const hasTranscript =
    transcriptEntry?.status === "ready" && transcriptCues.length > 0;
  const noTranscriptAvailable =
    transcriptEntry?.status === "empty" || transcriptEntry?.status === "error";
  const captionsLoading = transcriptEntry?.status === "loading";

  const captionToggleTitle = noTranscriptAvailable
    ? captionCopy.toggleNoTranscriptTitle
    : captionsLoading
      ? captionCopy.toggleLoadingTitle
      : captionsEnabled
        ? captionCopy.toggleHideTitle
        : captionCopy.toggleShowTitle;

  return (
    <>
      {isAudio && (
        <PlayerCaptionStrip
          cues={transcriptCues}
          currentTime={time}
          visible={captionsEnabled && hasTranscript}
          onJumpToCue={handleJumpToCaptionCue}
        />
      )}
      <div className="player-bar" ref={barRef}>
        {/* biome-ignore lint/a11y/useMediaCaption: pre-existing accessibility pattern preserved during Biome adoption */}
        <audio
          ref={audioRef}
          onTimeUpdate={(e) => {
            const cur = e.currentTarget.currentTime;
            const dur = e.currentTarget.duration;
            setTime(cur);
            setCurrentTime(cur);
            if (isAudio && track) {
              const now = Date.now();
              if (now - lastSavedAtRef.current >= SAVE_THROTTLE_MS) {
                savePosition(
                  track.articleId,
                  cur,
                  Number.isFinite(dur) ? dur : undefined,
                );
                lastSavedAtRef.current = now;
              }
            }
          }}
          onLoadedMetadata={(e) => {
            loadingRef.current = false;
            const dur = e.currentTarget.duration;
            setDuration(dur);
            setStoreDuration(dur);
            e.currentTarget.playbackRate = rate;
            e.currentTarget.volume = volume;
            e.currentTarget.muted = muted;

            if (isAudio && track) {
              const pendingSeek = usePlayer.getState().seekTarget;
              if (pendingSeek !== null) {
                fallbackResumeTimeRef.current = null;
                const clamped =
                  Number.isFinite(dur) && dur > 0
                    ? Math.min(dur, Math.max(0, pendingSeek))
                    : Math.max(0, pendingSeek);
                e.currentTarget.currentTime = clamped;
                setTime(clamped);
                setCurrentTime(clamped);
                clearSeekTarget();
              } else if (fallbackResumeTimeRef.current !== null) {
                const resumeAt = fallbackResumeTimeRef.current;
                fallbackResumeTimeRef.current = null;
                const clamped =
                  Number.isFinite(dur) && dur > 0
                    ? Math.min(dur, Math.max(0, resumeAt))
                    : Math.max(0, resumeAt);
                e.currentTarget.currentTime = clamped;
                setTime(clamped);
                setCurrentTime(clamped);
              } else {
                const saved = getSavedPosition(track.articleId);
                if (
                  saved !== null &&
                  saved > 0 &&
                  (!Number.isFinite(dur) || dur <= 0 || saved < dur - 15)
                ) {
                  e.currentTarget.currentTime = saved;
                  setTime(saved);
                  setCurrentTime(saved);
                }
              }
            }
          }}
          onEnded={() => {
            if (isAudio && track) {
              endedArticleIdRef.current = track.articleId;
              clearSavedPosition(track.articleId);
              const activeSleep = usePlayer.getState().sleepTimer;
              if (activeSleep?.mode === "end_of_episode") {
                clearSleepTimer();
                setPlaying(false);
                return;
              }
              const autoPlayNext = useUi.getState().prefs.podcastAutoPlayNext;
              if (autoPlayNext) {
                if (playNextFromQueue()) {
                  return;
                }
                if (track.feedId != null) {
                  const finishedId = track.articleId;
                  const feedId = track.feedId;
                  setPlaying(false);
                  void api
                    .listArticles(
                      { kind: "feed", value: feedId },
                      false,
                      null,
                      false,
                      40,
                      0,
                    )
                    .then(async (items) => {
                      if (!Array.isArray(items) || items.length < 2) return;
                      const idx = items.findIndex((it) => it.id === finishedId);
                      const nextSummary =
                        idx >= 0 && idx + 1 < items.length
                          ? items[idx + 1]
                          : idx > 0
                            ? items[idx - 1]
                            : null;
                      if (!nextSummary) return;
                      const detail = await api.getArticle(nextSummary.id);
                      const audio = detail.enclosures.find(
                        (enc) =>
                          enc.mimeType?.startsWith("audio") ||
                          /\.(mp3|m4a|ogg|opus|wav|aac)(\?|$)/i.test(enc.url),
                      );
                      if (!audio) return;
                      // Only start if the finished audio track is still the one
                      // loaded — the user may have closed the player, switched
                      // articles or started TTS while we were fetching.
                      const cur = usePlayer.getState().track;
                      if (
                        !cur ||
                        cur.kind !== "audio" ||
                        cur.articleId !== finishedId
                      ) {
                        return;
                      }
                      const resolved = resolvePodcastChapters({
                        chaptersJson: detail.chaptersJson,
                        showNotesHtml: detail.contentHtml,
                      });
                      usePlayer.getState().play({
                        kind: "audio",
                        articleId: detail.id,
                        feedId: detail.feedId,
                        title: detail.title,
                        feedTitle: detail.feedTitle,
                        src: audio.url,
                        artwork: detail.imageUrl,
                        durationSecs: detail.durationSecs ?? null,
                        chapters:
                          resolved.chapters.length > 0
                            ? resolved.chapters
                            : undefined,
                      });
                      if (
                        detail.chaptersUrl &&
                        !detail.chaptersJson &&
                        typeof api.fetchPodcastChapters === "function"
                      ) {
                        const nextArticleId = detail.id;
                        void Promise.resolve(
                          api.fetchPodcastChapters(nextArticleId),
                        )
                          .then((fetchedChapters) => {
                            const activeTrack = usePlayer.getState().track;
                            if (
                              !activeTrack ||
                              activeTrack.kind !== "audio" ||
                              activeTrack.articleId !== nextArticleId
                            ) {
                              return;
                            }
                            const updated = resolvePodcastChapters({
                              fetchedChapters,
                              chaptersJson: detail.chaptersJson,
                              showNotesHtml: detail.contentHtml,
                            });
                            if (updated.chapters.length > 0) {
                              usePlayer
                                .getState()
                                .setTrackChapters(
                                  nextArticleId,
                                  updated.chapters,
                                );
                            }
                          })
                          .catch(() => {});
                      }
                    })
                    .catch(() => {});
                  return;
                }
              }
            }
            setPlaying(false);
          }}
          onPlay={() => {
            loadingRef.current = false;
            if (isAudio) setPlaying(true);
          }}
          onPause={() => {
            if (!loadingRef.current && isAudio) {
              if (track) persistCurrentPosition(track.articleId);
              setPlaying(false);
            }
          }}
          onError={(e) => {
            if (!isAudio) return;
            if (
              activeSourceKindRef.current === "local" &&
              !remoteFallbackUsedRef.current &&
              audioSrc
            ) {
              const el = e.currentTarget;
              const pendingSeek = usePlayer.getState().seekTarget;
              if (pendingSeek === null) {
                const curPos =
                  Number.isFinite(el.currentTime) && el.currentTime > 0
                    ? el.currentTime
                    : time > 0
                      ? time
                      : null;
                fallbackResumeTimeRef.current = curPos;
              }
              remoteFallbackUsedRef.current = true;
              activeSourceKindRef.current = "remote";
              sourceReadyRef.current = true;
              loadingRef.current = true;
              setFailed(false);
              el.src = audioSrc;
              el.load();
              const playerState = usePlayer.getState();
              el.defaultPlaybackRate = playerState.rate;
              el.playbackRate = playerState.rate;
              el.volume = playerState.volume;
              el.muted = playerState.muted;
              setSourceReadyRev((r) => r + 1);
              return;
            }
            setFailed(true);
            setPlaying(false);
          }}
          preload="metadata"
        />
        {/* biome-ignore lint/a11y/useMediaCaption: dedicated audio element for Cloud TTS sentence playback */}
        <audio
          ref={cloudAudioRef}
          onEnded={() => {
            const state = usePlayer.getState();
            if (!state.playing || !state.track || state.track.kind !== "tts") {
              return;
            }
            if (state.sentenceIndex + 1 < state.track.sentences.length) {
              setSentenceIndex(state.sentenceIndex + 1, false);
            } else {
              ttsEndedRef.current = true;
              setPlaying(false);
            }
          }}
          onError={() => {
            if (!cloudBlobUrlRef.current) return;
            cloudSynthActiveRef.current = false;
            setCloudSynthesizing(false);
            stopCloudTts();
            cloudPrefetchRef.current = null;
            setTtsError(t("player.ttsError"));
            setPlaying(false);
          }}
          preload="auto"
        />

        <span className="player-ico">
          <Icon name={isTts ? "volume" : "headphones"} size={15} />
        </span>

        <div className="player-meta">
          <button
            type="button"
            className="player-title"
            onClick={() => {
              if (track.kind === "tts" && track.briefingId != null) {
                useUi.getState().openBriefing(track.briefingId);
              } else if (track.articleId != null) {
                useUi.getState().openArticle(track.articleId);
              }
            }}
            title={track.title}
            aria-label={t("player.openArticle", { title: track.title })}
          >
            {track.title}
          </button>
          <span className="player-feed">{track.feedTitle}</span>
        </div>

        <div className="player-controls">
          {isTts ? (
            <button
              type="button"
              className="player-btn"
              onClick={() => {
                ttsEndedRef.current = false;
                stepSentence(-1);
              }}
              title={t("player.prevSentence")}
              aria-label={t("player.prevSentence")}
              disabled={hasError || clampedSentence <= 0}
            >
              <Icon name="skip-prev" size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="player-btn"
              onClick={() => nudge(-15)}
              title={t("player.back15")}
              aria-label={t("player.back15")}
              disabled={failed}
            >
              <Icon name="skip-back" size={15} />
            </button>
          )}
          <button
            type="button"
            className={`player-btn play${isCloudLoading ? " is-loading" : ""}`}
            onClick={handlePlayToggle}
            title={playLabel}
            aria-label={playLabel}
            aria-busy={isCloudLoading || undefined}
          >
            {isCloudLoading ? (
              <span className="player-spinner" aria-hidden="true" />
            ) : (
              <Icon name={playing ? "pause" : "play"} size={15} />
            )}
          </button>
          {isTts ? (
            <button
              type="button"
              className="player-btn"
              onClick={() => {
                ttsEndedRef.current = false;
                stepSentence(1);
              }}
              title={t("player.nextSentence")}
              aria-label={t("player.nextSentence")}
              disabled={hasError || clampedSentence >= totalSentences - 1}
            >
              <Icon name="skip-next" size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="player-btn"
              onClick={() => nudge(30)}
              title={t("player.fwd30")}
              aria-label={t("player.fwd30")}
              disabled={failed}
            >
              <Icon name="skip-fwd" size={15} />
            </button>
          )}
        </div>

        {isAudio ? (
          failed ? (
            <span className="player-error" role="status">
              <Icon name="alert" size={13} />
              <span className="player-error-text" title={t("player.loadError")}>
                {t("player.loadError")}
              </span>
            </span>
          ) : (
            <>
              <span className="player-time">{clock(time)}</span>
              <input
                className="player-scrub"
                type="range"
                min={0}
                max={seekMax}
                step={1}
                value={Math.min(time, seekMax)}
                disabled={!seekable}
                onChange={(e) => seek(Number(e.target.value))}
                aria-label={t("player.seek")}
                aria-valuetext={clock(time)}
              />
              <span className="player-time">{clock(duration)}</span>
            </>
          )
        ) : ttsError ? (
          <span className="player-error" role="status">
            <Icon name="alert" size={13} />
            <span className="player-error-text" title={ttsError}>
              {ttsError}
            </span>
            {ttsEngine === "cloud" && (
              <button
                type="button"
                className="player-error-action"
                onClick={() => {
                  requestSettingsScrollTarget("briefing-tts-section");
                  dispatchOpenSettings("ai");
                }}
                title={t("player.ttsOpenSettings")}
              >
                <Icon name="settings" size={12} />
                <span>{t("player.ttsOpenSettings")}</span>
              </button>
            )}
          </span>
        ) : (
          <>
            <input
              className="player-scrub"
              type="range"
              min={0}
              max={Math.max(0, totalSentences - 1)}
              step={1}
              value={clampedSentence}
              disabled={totalSentences <= 1}
              onChange={(e) => {
                ttsEndedRef.current = false;
                setSentenceIndex(Number(e.target.value), true);
              }}
              aria-label={t("player.seekSentence")}
              aria-valuetext={t("player.sentenceProgress", {
                current: totalSentences > 0 ? clampedSentence + 1 : 0,
                total: totalSentences,
              })}
            />
            <span className="player-time">
              {totalSentences > 0 ? clampedSentence + 1 : 0} / {totalSentences}
            </span>
          </>
        )}

        {isTts && ttsEngine !== "cloud" && voices.length > 0 && (
          <select
            className="player-voice"
            value={voiceUri}
            onChange={(e) => setVoiceUri(e.target.value)}
            title={t("player.voice")}
            aria-label={t("player.voice")}
          >
            <option value="">{t("player.voiceDefault")}</option>
            {voices.map((v) => (
              <option key={v.voiceURI} value={v.voiceURI}>
                {v.name} ({v.lang})
              </option>
            ))}
          </select>
        )}

        {isAudio && track.chapters && track.chapters.length > 0 && (
          <div className="player-popover-wrap">
            <button
              type="button"
              className={`player-btn player-pill-btn${openMenu === "chapters" ? " active" : ""}`}
              onClick={() =>
                setOpenMenu((prev) => (prev === "chapters" ? null : "chapters"))
              }
              title={
                activeChapter
                  ? `${t("player.chapters")}: ${activeChapter.title}`
                  : t("player.chapters")
              }
              aria-label={t("player.chapters")}
              aria-expanded={openMenu === "chapters"}
            >
              <Icon name="bookmark" size={14} />
              <span
                className={`player-pill-text${activeChapter ? " player-chapter-pill-text" : ""}`}
              >
                {activeChapter ? activeChapter.title : track.chapters.length}
              </span>
            </button>
            {openMenu === "chapters" && (
              <div
                ref={popoverRef}
                className="player-popover player-chapters-popover"
                tabIndex={-1}
                data-papr-overlay="popover"
              >
                <div id={chaptersHeadId} className="player-popover-header">
                  <span>
                    {t("player.chapters")} ({track.chapters.length})
                  </span>
                </div>
                <div
                  ref={(el) => {
                    menuListRef.current = el;
                  }}
                  role="menu"
                  aria-labelledby={chaptersHeadId}
                  onKeyDown={onPopoverMenuKeyDown}
                >
                  <ul className="player-chapters-list" role="none">
                    {track.chapters.map((ch, idx) => {
                      const nextStart =
                        idx + 1 < (track.chapters?.length ?? 0)
                          ? (track.chapters?.[idx + 1]?.startSec ??
                            Number.POSITIVE_INFINITY)
                          : Number.POSITIVE_INFINITY;
                      const active = time >= ch.startSec && time < nextStart;
                      return (
                        <li
                          key={`${ch.startSec}-${ch.title}`}
                          className="player-chapter-item"
                          role="none"
                        >
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={active}
                            className={`player-chapter-btn${active ? " active" : ""}`}
                            onClick={() => {
                              seek(ch.startSec);
                              setPlaying(true);
                              setOpenMenu(null);
                            }}
                          >
                            <span className="player-chapter-ts">
                              {formatTimestamp(ch.startSec)}
                            </span>
                            <span className="player-chapter-title">
                              {ch.title}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="player-popover-wrap">
          <button
            type="button"
            className={`player-btn player-pill-btn${sleepTimer ? " active" : ""}`}
            onClick={() =>
              setOpenMenu((prev) => (prev === "sleep" ? null : "sleep"))
            }
            title={t("player.sleepTimer")}
            aria-label={t("player.sleepTimer")}
            aria-expanded={openMenu === "sleep"}
          >
            <Icon name="clock" size={14} />
            {sleepLabel && (
              <span className="player-pill-text">{sleepLabel}</span>
            )}
          </button>
          {openMenu === "sleep" && (
            <div
              ref={popoverRef}
              className="player-popover player-sleep-popover"
              tabIndex={-1}
              data-papr-overlay="popover"
            >
              <div id={sleepHeadId} className="player-popover-header">
                <span>{t("player.sleepTimer")}</span>
              </div>
              <div
                ref={(el) => {
                  menuListRef.current = el;
                }}
                className="player-sleep-options"
                role="menu"
                aria-labelledby={sleepHeadId}
                onKeyDown={onPopoverMenuKeyDown}
              >
                {SLEEP_PRESETS_MIN.map((m) => {
                  const presetActive =
                    sleepTimer?.mode === "countdown" &&
                    selectedSleepMinutes === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      role="menuitemradio"
                      aria-checked={presetActive}
                      className={`player-sleep-option${presetActive ? " active" : ""}`}
                      onClick={() => {
                        setSelectedSleepMinutes(m);
                        setSleepTimerMinutes(m);
                        setOpenMenu(null);
                      }}
                    >
                      {t("player.sleepMinutes", { minutes: m })}
                    </button>
                  );
                })}
                {isAudio && (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={sleepTimer?.mode === "end_of_episode"}
                    className={`player-sleep-option${sleepTimer?.mode === "end_of_episode" ? " active" : ""}`}
                    onClick={() => {
                      setSelectedSleepMinutes(null);
                      setSleepTimerEndOfEpisode();
                      setOpenMenu(null);
                    }}
                  >
                    {t("player.sleepEndOfEpisode")}
                  </button>
                )}
                {sleepTimer && (
                  <button
                    type="button"
                    role="menuitem"
                    className="player-sleep-option danger"
                    onClick={() => {
                      setSelectedSleepMinutes(null);
                      clearSleepTimer();
                      setOpenMenu(null);
                    }}
                  >
                    {t("player.sleepCancel")}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {isAudio && (
          <div className="player-popover-wrap">
            <button
              type="button"
              className={`player-btn player-pill-btn${queue.length > 0 ? " active" : ""}`}
              onClick={() =>
                setOpenMenu((prev) => (prev === "queue" ? null : "queue"))
              }
              title={t("player.queue")}
              aria-label={t("player.queue")}
              aria-expanded={openMenu === "queue"}
            >
              <Icon name="list" size={14} />
              {queue.length > 0 && (
                <span className="player-pill-text">{queue.length}</span>
              )}
            </button>
            {openMenu === "queue" && (
              <div
                ref={popoverRef}
                className="player-popover player-queue-popover"
                role="dialog"
                aria-label={t("player.queue")}
                tabIndex={-1}
                data-papr-overlay="popover"
              >
                <div className="player-popover-header">
                  <span>
                    {t("player.queue")}
                    {queue.length > 0 ? ` (${queue.length})` : ""}
                  </span>
                  {queue.length > 0 && (
                    <button
                      type="button"
                      className="player-popover-clear"
                      onClick={clearQueue}
                    >
                      {t("player.queueClear")}
                    </button>
                  )}
                </div>
                {queue.length === 0 ? (
                  <div className="player-popover-empty">
                    {t("player.queueEmpty")}
                  </div>
                ) : (
                  <ul className="player-queue-list">
                    {queue.map((item, idx) => (
                      <li key={item.articleId} className="player-queue-item">
                        <button
                          type="button"
                          className="player-queue-play"
                          onClick={() => handlePlayQueued(item)}
                          title={item.title}
                        >
                          <span className="player-queue-title">
                            {item.title}
                          </span>
                          <span className="player-queue-feed">
                            {item.feedTitle}
                          </span>
                        </button>
                        <div className="player-queue-actions">
                          <button
                            type="button"
                            className="player-queue-act"
                            disabled={idx === 0}
                            onClick={() => moveQueueItem(idx, idx - 1)}
                            aria-label={t("player.queueMoveUp")}
                            title={t("player.queueMoveUp")}
                          >
                            <Icon name="arrow-up" size={12} />
                          </button>
                          <button
                            type="button"
                            className="player-queue-act"
                            disabled={idx === queue.length - 1}
                            onClick={() => moveQueueItem(idx, idx + 1)}
                            aria-label={t("player.queueMoveDown")}
                            title={t("player.queueMoveDown")}
                          >
                            <Icon name="arrow-down" size={12} />
                          </button>
                          <button
                            type="button"
                            className="player-queue-act"
                            onClick={() => removeFromQueue(item.articleId)}
                            aria-label={t("player.queueRemove")}
                            title={t("player.queueRemove")}
                          >
                            <Icon name="x" size={12} />
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        <div className="player-volume-group">
          <button
            type="button"
            className={`player-btn player-volume-btn${muted || volume === 0 ? " is-muted" : ""}`}
            onClick={toggleMuted}
            title={muted ? ctrlCopy.unmute : ctrlCopy.mute}
            aria-label={muted ? ctrlCopy.unmute : ctrlCopy.mute}
            aria-pressed={muted}
          >
            <Icon name={muted || volume === 0 ? "mute" : "volume"} size={14} />
          </button>
          <input
            type="range"
            className="player-volume-slider"
            min={0}
            max={1}
            step={0.01}
            value={muted ? 0 : volume}
            onChange={(e) => {
              const next = Number.parseFloat(e.currentTarget.value);
              if (Number.isFinite(next)) {
                setVolume(next);
              }
            }}
            onPointerUp={flushTtsVolume}
            onMouseUp={flushTtsVolume}
            onKeyUp={flushTtsVolume}
            onBlur={flushTtsVolume}
            aria-label={ctrlCopy.volumeSlider}
            aria-valuetext={`${Math.round((muted ? 0 : volume) * 100)}%`}
          />
        </div>

        {isAudio && (
          <button
            type="button"
            className={`player-btn player-pill-btn${captionsEnabled && hasTranscript ? " active" : ""}`}
            onClick={toggleCaptions}
            disabled={noTranscriptAvailable}
            title={captionToggleTitle}
            aria-label={captionCopy.toggleLabel}
            aria-pressed={captionsEnabled && !noTranscriptAvailable}
          >
            <Icon name="text" size={14} />
            <span className="player-pill-text">
              {captionCopy.toggleShortLabel}
            </span>
          </button>
        )}

        <div className="player-popover-wrap">
          <button
            type="button"
            className={`player-btn rate${openMenu === "speed" ? " active" : ""}`}
            onClick={() =>
              setOpenMenu((prev) => (prev === "speed" ? null : "speed"))
            }
            title={t("player.speed")}
            aria-label={t("player.speedValue", { rate })}
            aria-expanded={openMenu === "speed"}
          >
            {rate}×
          </button>
          {openMenu === "speed" && (
            <div
              ref={popoverRef}
              className="player-popover player-speed-popover"
              role="dialog"
              aria-label={ctrlCopy.speedTitle}
              tabIndex={-1}
              data-papr-overlay="popover"
            >
              <div className="player-popover-header">
                <span>{ctrlCopy.speedTitle}</span>
                <button
                  type="button"
                  className="player-speed-header-reset"
                  disabled={rate === 1}
                  onClick={() => setRateImmediate(1)}
                  title={ctrlCopy.speedReset}
                  aria-label={ctrlCopy.speedReset}
                >
                  {ctrlCopy.speedReset}
                </button>
              </div>
              <div className="player-speed-grid">
                {PLAYBACK_RATES.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`player-speed-preset${rate === preset ? " active" : ""}`}
                    aria-pressed={rate === preset}
                    onClick={() => setRateImmediate(preset)}
                    title={`${preset}×`}
                    aria-label={`${preset}×`}
                  >
                    {preset}×
                  </button>
                ))}
              </div>
              <div className="player-speed-fine">
                <div className="player-speed-stepper">
                  <button
                    type="button"
                    className="player-speed-step-btn"
                    disabled={rate <= MIN_PLAYBACK_RATE}
                    onClick={() => stepRate(-PLAYBACK_RATE_STEP)}
                    title={ctrlCopy.speedDecrease}
                    aria-label={ctrlCopy.speedDecrease}
                  >
                    -0.05×
                  </button>
                  <span className="player-speed-readout">{rate}×</span>
                  <button
                    type="button"
                    className="player-speed-step-btn"
                    disabled={rate >= MAX_PLAYBACK_RATE}
                    onClick={() => stepRate(PLAYBACK_RATE_STEP)}
                    title={ctrlCopy.speedIncrease}
                    aria-label={ctrlCopy.speedIncrease}
                  >
                    +0.05×
                  </button>
                </div>
                <input
                  type="range"
                  className="player-speed-slider"
                  min={MIN_PLAYBACK_RATE}
                  max={MAX_PLAYBACK_RATE}
                  step={PLAYBACK_RATE_STEP}
                  value={rate}
                  onChange={(e) => {
                    const next = Number.parseFloat(e.currentTarget.value);
                    if (Number.isFinite(next)) {
                      setRate(next);
                    }
                  }}
                  onPointerUp={flushTtsRate}
                  onMouseUp={flushTtsRate}
                  onKeyUp={flushTtsRate}
                  onBlur={flushTtsRate}
                  aria-label={ctrlCopy.speedSlider}
                  aria-valuetext={`${rate}×`}
                />
              </div>
            </div>
          )}
        </div>
        <button
          type="button"
          className="player-btn"
          onClick={handleClose}
          title={t("player.close")}
          aria-label={t("player.close")}
        >
          <Icon name="x" size={14} />
        </button>
      </div>
    </>
  );
}
