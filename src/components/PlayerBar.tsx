import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSpeechVoices } from "../hooks/useSpeechVoices";
import { cancelSpeech, resolveVoice } from "../lib/tts";
import { PLAYBACK_RATES, usePlayer } from "../player";
import { useUi } from "../store";
import Icon from "./Icon";

/** m:ss for a seconds value, or h:mm:ss past an hour (podcasts run long);
 *  "–:––" while the duration is unknown. */
function clock(s: number): string {
  if (!isFinite(s) || s < 0) return "–:––";
  const total = Math.floor(s);
  const sec = (total % 60).toString().padStart(2, "0");
  const min = Math.floor(total / 60) % 60;
  const hr = Math.floor(total / 3600);
  return hr > 0
    ? `${hr}:${min.toString().padStart(2, "0")}:${sec}`
    : `${min}:${sec}`;
}

/**
 * Persistent audio & read-aloud mini-player. Mounted once at the app shell, it
 * keeps a podcast episode or TTS article session playing while the user browses
 * other articles. Renders nothing until a track is loaded.
 */
export default function PlayerBar() {
  const { t } = useTranslation();
  const track = usePlayer((s) => s.track);
  const playing = usePlayer((s) => s.playing);
  const rate = usePlayer((s) => s.rate);
  const sentenceIndex = usePlayer((s) => s.sentenceIndex);
  const ttsRevision = usePlayer((s) => s.ttsRevision);
  const voiceUri = usePlayer((s) => s.voiceUri);
  const setPlaying = usePlayer((s) => s.setPlaying);
  const toggle = usePlayer((s) => s.toggle);
  const setRate = usePlayer((s) => s.setRate);
  const setSentenceIndex = usePlayer((s) => s.setSentenceIndex);
  const stepSentence = usePlayer((s) => s.stepSentence);
  const jumpToSentence = usePlayer((s) => s.jumpToSentence);
  const setVoiceUri = usePlayer((s) => s.setVoiceUri);
  const close = usePlayer((s) => s.close);

  const audioRef = useRef<HTMLAudioElement>(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [failed, setFailed] = useState(false);
  // True between starting a new src `load()` and its metadata arriving. The
  // element fires a spurious `pause` while it resets for the new src; that
  // pause must not be mirrored into the store (it would cancel the new track).
  const loadingRef = useRef(false);

  // Web Speech TTS state.
  const {
    supported: ttsSupported,
    voices,
    ready: voicesReady,
    refresh: refreshVoices,
  } = useSpeechVoices();
  const [ttsError, setTtsError] = useState<string | null>(null);
  // Monotonically increasing token so stale onend/onerror callbacks from
  // cancelled utterances are always ignored.
  const speakTokenRef = useRef(0);
  // True once the final sentence of a TTS session finishes naturally, so
  // pressing Play again restarts from sentence 0.
  const ttsEndedRef = useRef(false);

  const isAudio = track?.kind === "audio";
  const isTts = track?.kind === "tts";
  const audioSrc = isAudio ? track.src : null;

  // Cancel any active speechSynthesis on app unload or PlayerBar unmount so
  // orphaned speech never continues after the window closes.
  useEffect(() => {
    const onUnload = () => cancelSpeech();
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("pagehide", onUnload);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("pagehide", onUnload);
      cancelSpeech();
    };
  }, []);

  // Load a new src and reset the timeline when an audio track changes, or
  // stop the <audio> element cleanly when switching to TTS / closing.
  // biome-ignore lint/correctness/useExhaustiveDependencies: audioSrc tracks the active audio enclosure URL
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    if (!audioSrc) {
      loadingRef.current = true;
      el.pause();
      el.removeAttribute("src");
      setTime(0);
      setDuration(0);
      setFailed(false);
      return;
    }
    loadingRef.current = true;
    el.src = audioSrc;
    el.load();
    setTime(0);
    setDuration(0);
    setFailed(false);
  }, [audioSrc]);

  // Reflect play/pause intent onto the <audio> element for podcast tracks.
  useEffect(() => {
    const el = audioRef.current;
    if (!el || !audioSrc) return;
    if (playing) {
      // Re-requesting playback of a track that previously failed (same src,
      // so the track-change effect above does not re-run) should retry the
      // load — the failure may have been a transient network error. Without
      // this the player stays permanently stuck on "load error".
      if (failed) {
        setFailed(false);
        // `el.load()` resets the element, which fires a transient `pause`.
        // Flag the reload so `onPause` ignores that pause — otherwise it would
        // mirror `playing → false` into the store and cancel the very retry
        // the user just asked for (leaving the track stuck until a 2nd click).
        loadingRef.current = true;
        el.load();
      }
      el.play().catch(() => setPlaying(false));
    } else {
      el.pause();
    }
  }, [playing, audioSrc, setPlaying, failed]);

  // Keep the element's speed in sync with the store. `defaultPlaybackRate` is
  // set alongside `playbackRate` because loading a new src resets the live
  // `playbackRate` back to `defaultPlaybackRate` once the media is ready — so
  // without this a track switch would silently snap the user's chosen speed
  // back to 1×. The `onLoadedMetadata` handler re-asserts it after the load
  // actually completes, which is when the reset would otherwise land.
  // biome-ignore lint/correctness/useExhaustiveDependencies: audioSrc re-applies playbackRate whenever a new audio src loads
  useEffect(() => {
    const el = audioRef.current;
    if (el) {
      el.defaultPlaybackRate = rate;
      el.playbackRate = rate;
    }
  }, [rate, audioSrc]);

  // Reset TTS error & ended flag whenever a new TTS session is loaded or closed.
  const ttsSessionKey = isTts ? `${track.articleId}:${track.bodyVersion}` : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: ttsSessionKey intentionally triggers reset on session change
  useEffect(() => {
    ttsEndedRef.current = false;
    setTtsError(null);
    if (!isTts) {
      speakTokenRef.current += 1;
      cancelSpeech();
    }
  }, [isTts, ttsSessionKey]);

  // Clear a "no voices" error once voices arrive without disturbing active speech.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ttsError retriggers recovery when a voice error is mapped while voices are already loaded
  useEffect(() => {
    if (voicesReady && voices.length > 0) {
      setTtsError((prev) => (prev === t("player.ttsNoVoices") ? null : prev));
    }
  }, [voices.length, voicesReady, t, ttsError]);

  // Drive window.speechSynthesis sentence by sentence when a TTS track is active.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ttsRevision intentionally triggers re-speaking on explicit seeks/restarts
  useEffect(() => {
    if (!isTts || !track) return;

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
    utterance.rate = rate;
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
        state.track.articleId !== track.articleId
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
    playing,
    sentenceIndex,
    ttsRevision,
    rate,
    voiceUri,
    voices,
    voicesReady,
    ttsSupported,
    setPlaying,
    setSentenceIndex,
    t,
  ]);

  if (!track) return null;

  // A finite, seekable upper bound. The element's `duration` is `Infinity`
  // for a live stream and `NaN` before metadata loads — feeding either into
  // the `<input type="range">` `max` makes the browser reject the attribute
  // and fall back to its default max of 100, which pins the thumb to the far
  // right and turns a drag into a meaningless 0–100s seek. `clock(duration)`
  // still gets the raw value so an unknown total shows as "–:––".
  const seekMax = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const seekable = seekMax > 0;

  const seek = (to: number) => {
    const el = audioRef.current;
    if (el && isFinite(to)) {
      el.currentTime = to;
      setTime(to);
    }
  };
  const nudge = (delta: number) =>
    seek(Math.min(seekMax || Infinity, Math.max(0, time + delta)));
  const cycleRate = () => {
    // indexOf is -1 for an unknown rate, so this lands on the first entry.
    const i = PLAYBACK_RATES.indexOf(rate as (typeof PLAYBACK_RATES)[number]);
    setRate(PLAYBACK_RATES[(i + 1) % PLAYBACK_RATES.length]);
  };

  const totalSentences = isTts ? track.sentences.length : 0;
  const clampedSentence = isTts
    ? Math.min(sentenceIndex, Math.max(0, totalSentences - 1))
    : 0;
  const hasError = isAudio ? failed : ttsError != null;

  const handlePlayToggle = () => {
    if (isTts) {
      if (ttsError) {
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
    speakTokenRef.current += 1;
    cancelSpeech();
    close();
  };

  const playLabel = hasError
    ? t("player.retry")
    : playing
      ? t("player.pause")
      : t("player.play");

  return (
    <div className="player-bar">
      {/* biome-ignore lint/a11y/useMediaCaption: pre-existing accessibility pattern preserved during Biome adoption */}
      <audio
        ref={audioRef}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          // The new src is ready: any further `pause` is now a genuine one
          // (user / media key), so let `onPause` mirror it to the store.
          loadingRef.current = false;
          setDuration(e.currentTarget.duration);
          // The element resets playbackRate to its default once new media is
          // loaded — re-apply the chosen speed so a track switch keeps it.
          e.currentTarget.playbackRate = rate;
        }}
        onEnded={() => setPlaying(false)}
        // The element's play state can change without the store driving it —
        // hardware media keys (F8 / AirPods) and the macOS Now Playing widget
        // pause/resume the <audio> directly. Mirror those back into the store
        // so the play/pause button never shows the wrong icon (and a click is
        // not wasted just re-syncing the state). Re-asserting the same value
        // is a no-op for both the store and the play/pause effect.
        onPlay={() => {
          loadingRef.current = false;
          if (isAudio) setPlaying(true);
        }}
        onPause={() => {
          // `pause` also fires transiently while the element resets for a new
          // src; that pause is internal, not a user/media-key pause, so it
          // must not flip the store off (it would cancel the new track).
          if (!loadingRef.current && isAudio) setPlaying(false);
        }}
        onError={() => {
          if (!isAudio) return;
          // A bad enclosure URL or unsupported codec would otherwise leave
          // the bar stuck at 0:00 with no hint of what went wrong.
          setFailed(true);
          setPlaying(false);
        }}
        preload="metadata"
      />

      <span className="player-ico">
        <Icon name={isTts ? "volume" : "headphones"} size={15} />
      </span>

      <div className="player-meta">
        <button
          type="button"
          className="player-title"
          onClick={() => useUi.getState().openArticle(track.articleId)}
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
          className="player-btn play"
          onClick={handlePlayToggle}
          title={playLabel}
          aria-label={playLabel}
        >
          <Icon name={playing ? "pause" : "play"} size={15} />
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
            {t("player.loadError")}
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
              // A live stream / not-yet-loaded media has no finite length to
              // seek within — leave the scrubber inert rather than letting it
              // pretend an absolute position the element can't honour.
              disabled={!seekable}
              onChange={(e) => seek(Number(e.target.value))}
              aria-label={t("player.seek")}
              // Announce the elapsed time, not the raw second count.
              aria-valuetext={clock(time)}
            />
            <span className="player-time">{clock(duration)}</span>
          </>
        )
      ) : ttsError ? (
        <span className="player-error" role="status">
          <Icon name="alert" size={13} />
          {ttsError}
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

      {isTts && voices.length > 0 && (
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

      <button
        type="button"
        className="player-btn rate"
        onClick={cycleRate}
        title={t("player.speed")}
        aria-label={t("player.speedValue", { rate })}
      >
        {rate}×
      </button>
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
  );
}
